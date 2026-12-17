import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { createDbClient } from "@tedix/db/client";
import {
	TediEmailAddressConflictError,
	TediEmailAddressInvalidError,
} from "@tedix/db/queries/tedi-email/addresses";
import { TediEmailTargetNotFoundError } from "@tedix/db/queries/tedi-email/threads";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { tediEmailContractRouter } from "./tedi-email";

const queries = vi.hoisted(() => ({
	address: vi.fn(),
	tedi: vi.fn(),
	activeSlug: vi.fn(),
	ingest: vi.fn(),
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

function context(overrides: Partial<BaseContext>): BaseContext {
	return {
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		url: new URL("https://api.tedix.test/rpc/tediEmail"),
		...overrides,
	} as BaseContext;
}
function clientFor(overrides: Partial<BaseContext>) {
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
	createRouterClient(tediEmailContractRouter, {
		context: userContext(permissions, organizationId),
	});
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
	const worker = (routingPolicy: unknown = null) => ({
		tediId: "tedi-1",
		organizationId: "org-1",
		routingPolicy,
	});

	beforeEach(() => {
		vi.resetAllMocks();
		queries.address.mockImplementation(async (_db, address: string) =>
			address === "worker@tedix.tech" ? worker() : null,
		);
		queries.tedi.mockResolvedValue({ id: "tedi-1", organizationId: "org-1" });
		queries.member.mockResolvedValue(undefined);
		queries.recentCount.mockResolvedValue(0);
		queries.ingest.mockResolvedValue({
			thread: { id: "thread-1" },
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
				tediId: "tedi-1",
				organizationId: "org-1",
				to: input.to,
				textBody: input.body,
				senderTrust: "untrusted",
			}),
		);
		expect(queries.mark).not.toHaveBeenCalled();
		expect(queries.activeSlug).not.toHaveBeenCalled();
	});

	it("does not deliver to a slug without an address row", async () => {
		queries.address.mockResolvedValue(null);
		await expect(
			service().inboundEmail({ ...input, slug: "worker" }),
		).resolves.toEqual({ delivered: false });
		expect(queries.ingest).not.toHaveBeenCalled();
	});

	it("trusts an organization member only with an aligned DKIM or DMARC pass", async () => {
		queries.member.mockResolvedValue({ id: "member-1", status: "active" });
		const evil = {
			...authPass,
			dkimDomain: "evil.net",
			dmarcDomain: "evil.net",
		};
		for (const authResults of [undefined, evil]) {
			await expect(
				service().inboundEmail({ ...input, authResults }),
			).resolves.toMatchObject({ senderTrust: "untrusted" });
		}
		queries.recentCount.mockClear();
		await expect(
			service().inboundEmail({ ...input, authResults: authPass }),
		).resolves.toMatchObject({
			senderTrust: "trusted",
			ingressDecision: "deliver",
		});
		expect(queries.member).toHaveBeenCalledWith(
			expect.anything(),
			"org-1",
			"sender@example.com",
		);
		expect(queries.recentCount).not.toHaveBeenCalled();
	});

	it("trusts a same-organization tedi address, not one from another tenant", async () => {
		const rows: Record<string, unknown> = {
			"worker@tedix.tech": worker(),
			"peer@tedix.tech": { tediId: "tedi-2", organizationId: "org-1" },
			"foreign@tedix.tech": { tediId: "tedi-9", organizationId: "org-9" },
		};
		queries.address.mockImplementation(
			async (_db, address: string) => rows[address] ?? null,
		);
		const authResults = {
			...authPass,
			dkimDomain: "tedix.tech",
			dmarcDomain: "tedix.tech",
		};
		for (const [email, senderTrust] of [
			["peer@tedix.tech", "trusted"],
			["foreign@tedix.tech", "untrusted"],
		]) {
			await expect(
				service().inboundEmail({ ...input, from: { email }, authResults }),
			).resolves.toMatchObject({ senderTrust });
		}
	});

	it("quarantines spam-scored mail: persisted, marked spam, never delivered", async () => {
		await expect(
			service().inboundEmail({ ...input, spamScore: 7.5 }),
		).resolves.toMatchObject({
			delivered: true,
			messageId: "message-1",
			ingressDecision: "quarantine",
		});
		expect(queries.ingest).toHaveBeenCalledTimes(1);
		expect(queries.mark).toHaveBeenCalledWith(expect.anything(), {
			tediId: "tedi-1",
			organizationId: "org-1",
			threadId: "thread-1",
			spam: true,
		});
	});

	it("applies the address routing policy for untrusted senders and the rate limit", async () => {
		queries.address.mockResolvedValue(
			worker({ untrustedSenders: "quarantine" }),
		);
		await expect(service().inboundEmail(input)).resolves.toMatchObject({
			senderTrust: "untrusted",
			ingressDecision: "quarantine",
		});

		queries.address.mockResolvedValue(
			worker({ allowedSenders: ["@example.com"] }),
		);
		await expect(
			service().inboundEmail({ ...input, authResults: authPass }),
		).resolves.toMatchObject({
			senderTrust: "trusted",
			ingressDecision: "deliver",
		});

		queries.address.mockResolvedValue(
			worker({ allowedSenders: ["@Trusted.Example", "Ada@Example.com"] }),
		);
		queries.recentCount.mockResolvedValue(21);
		await expect(service().inboundEmail(input)).resolves.toMatchObject({
			senderTrust: "untrusted",
			ingressDecision: "quarantine",
		});
		expect(queries.recentCount).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				tediId: "tedi-1",
				organizationId: "org-1",
				excludeFromAddrs: ["@trusted.example", "ada@example.com"],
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
		[new Error("D1 overloaded: private storage detail"), ...internal],
	] as [Error, string, number, string][])(
		'serializes "%s" as %s %i',
		async (failure, code, status, message) => {
			vi.resetAllMocks();
			queries.tedi.mockResolvedValue(tediRow);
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
		organizationId: "org-1",
	};
	const dispatch = {
		kind: "worker_dispatch" as const,
		messageId,
		result: "skipped" as const,
		elapsedMs: 0,
	};

	beforeEach(() => {
		vi.resetAllMocks();
		queries.tedi.mockResolvedValue({ id: TEDI, organizationId: "org-1" });
		queries.identity.mockResolvedValue(message);
		queries.byHeader.mockResolvedValue({ status: "found", message });
		queries.recordOutcome.mockResolvedValue({
			id: "receipt-1",
			duplicate: false,
		});
	});

	it("rejects non-service callers before an outcome lookup", async () => {
		await rejectsWith(clientFor({}).recordOutcome(dispatch), "UNAUTHORIZED");
		expect(queries.identity).not.toHaveBeenCalled();
		expect(queries.recordOutcome).not.toHaveBeenCalled();
	});

	it("records a worker observation against an existing inbound message only", async () => {
		const observation = { ...dispatch, result: "sdk_returned" as const };
		await expect(
			service().recordOutcome({ ...observation, elapsedMs: 42 }),
		).resolves.toEqual({ id: "receipt-1", messageId, duplicate: false });
		expect(queries.recordOutcome).toHaveBeenCalledWith(expect.anything(), {
			...observation,
			message,
			elapsedMs: 42,
		});
		queries.identity.mockResolvedValue(null);
		await rejectsWith(service().recordOutcome(dispatch), "NOT_FOUND");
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
		await service().recordOutcome(observation);
		expect(queries.byHeader).toHaveBeenCalledWith(expect.anything(), {
			tediId: TEDI,
			messageIdHeader: "<source@example.org>",
		});
		queries.byHeader.mockResolvedValue({ status: "ambiguous" });
		await rejectsWith(service().recordOutcome(observation), "CONFLICT");
		queries.byHeader.mockResolvedValue({ status: "missing" });
		await rejectsWith(service().recordOutcome(observation), "NOT_FOUND");
		expect(queries.recordOutcome).toHaveBeenCalledTimes(1);
	});
});

describe("tenant self-serve mailbox addresses", () => {
	const ADDRESS_ID = "53146845-24c0-4e89-b681-9309a98156a3";
	const orgAdmin = (organizationId = ORG, permissions = ["tedis:update"]) =>
		user(permissions, organizationId);
	const tedi = () => tediJwt(["mcp:messaging.write"]);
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
		vi.resetAllMocks();
		queries.tedi.mockResolvedValue(tediRow);
		queries.createAddress.mockImplementation(async (_db, input) => ({
			...row,
			...input,
		}));
		queries.addressById.mockResolvedValue(row);
		queries.updateAddressStatus.mockImplementation(async (_db, input) => ({
			...row,
			...input,
		}));
		queries.deleteAddress.mockResolvedValue({
			id: ADDRESS_ID,
			address: row.address,
		});
	});

	it("lets an org admin create and activate its own slug address", async () => {
		const { address } = await orgAdmin().createAddress({
			tediId: TEDI,
			address: "Worker@Tedix.tech",
			kind: "primary",
		});
		expect(address).toMatchObject({
			address: "worker@tedix.tech",
			status: "active",
			kind: "primary",
		});
		expect(queries.createAddress).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ status: "active", organizationId: ORG }),
		);

		const plus = await orgAdmin().createAddress({
			tediId: TEDI,
			address: "worker+billing@tedix.tech",
			kind: "plus",
		});
		expect(plus.address).toMatchObject({ status: "active", kind: "plus" });
	});

	it("rejects a local part that is not the tedi slug, a bad plus tag, or a foreign domain", async () => {
		for (const [address, kind] of [
			["other@tedix.tech", "primary"],
			["worker+Bad_Tag@tedix.tech", "plus"],
			["other+tag@tedix.tech", "plus"],
			["worker@example.com", "primary"],
		] as const) {
			await rejectsWith(
				orgAdmin().createAddress({ tediId: TEDI, address, kind }),
				"BAD_REQUEST",
			);
		}
		expect(queries.createAddress).not.toHaveBeenCalled();
	});

	it("maps a duplicate to CONFLICT, a malformed address to BAD_REQUEST, and rethrows other failures", async () => {
		const create = {
			tediId: TEDI,
			address: "worker@tedix.tech",
			kind: "primary" as const,
		};
		queries.createAddress.mockRejectedValueOnce(
			new TediEmailAddressConflictError(create.address),
		);
		await rejectsWith(orgAdmin().createAddress(create), "CONFLICT");
		queries.createAddress.mockRejectedValueOnce(
			new TediEmailAddressInvalidError(),
		);
		await rejectsWith(orgAdmin().createAddress(create), "BAD_REQUEST");
		queries.createAddress.mockRejectedValueOnce(new Error("connection lost"));
		await expect(orgAdmin().createAddress(create)).rejects.toMatchObject({
			message: "connection lost",
		});
	});

	it("keeps custom-domain activation behind platform authority", async () => {
		const custom = {
			tediId: TEDI,
			address: "worker@example.com",
			kind: "custom_domain" as const,
		};
		await rejectsWith(
			orgAdmin().createAddress({ ...custom, status: "active" }),
			"FORBIDDEN",
		);
		const { address } = await orgAdmin().createAddress(custom);
		expect(address.status).toBe("reserved");

		queries.addressById.mockResolvedValue({
			...row,
			address: "worker@example.com",
			domain: "example.com",
			kind: "custom_domain",
			status: "reserved",
		});
		await rejectsWith(
			orgAdmin().updateAddress({ ...target, status: "active" }),
			"FORBIDDEN",
		);
		await rejectsWith(orgAdmin().deleteAddress(target), "FORBIDDEN");
		expect(queries.updateAddressStatus).not.toHaveBeenCalled();
		expect(queries.deleteAddress).not.toHaveBeenCalled();
	});

	it("keeps a tedi JWT on reserved and out of mailbox administration", async () => {
		const { address } = await tedi().createAddress({
			tediId: TEDI,
			address: "worker@tedix.tech",
			kind: "primary",
			status: "active",
		});
		expect(address.status).toBe("reserved");
		await rejectsWith(
			tedi().updateAddress({ ...target, status: "paused" }),
			"FORBIDDEN",
		);
		await rejectsWith(tedi().deleteAddress(target), "FORBIDDEN");
	});

	it("validates and lowercases the routing policy and refuses a move back to reserved", async () => {
		for (const routingPolicy of [
			{ allowedSenders: ["not-an-email"] },
			{ spamThreshold: 99 },
			{ unknownKey: true } as never,
		]) {
			await rejectsWith(
				orgAdmin().updateAddress({ ...target, routingPolicy }),
				"BAD_REQUEST",
			);
		}
		await rejectsWith(
			orgAdmin().updateAddress({ ...target, status: "reserved" }),
			"BAD_REQUEST",
		);

		const { address } = await orgAdmin().updateAddress({
			...target,
			status: "paused",
			routingPolicy: {
				allowedSenders: [" Alice@Example.com ", "@Partner.example.com"],
				untrustedSenders: "quarantine",
				spamThreshold: 3,
			},
		});
		expect(address.status).toBe("paused");
		expect(address.routingPolicy).toEqual({
			allowedSenders: ["alice@example.com", "@partner.example.com"],
			untrustedSenders: "quarantine",
			spamThreshold: 3,
		});
	});

	it("deletes an own shared-domain address", async () => {
		await expect(orgAdmin().deleteAddress(target)).resolves.toEqual({
			deleted: true,
			addressId: ADDRESS_ID,
			address: "worker@tedix.tech",
		});
		expect(queries.deleteAddress).toHaveBeenCalledWith(expect.anything(), {
			id: ADDRESS_ID,
			tediId: TEDI,
			organizationId: ORG,
		});
	});

	it("denies a caller from another organization and one without tedis:update", async () => {
		const create = {
			tediId: TEDI,
			address: "worker@tedix.tech",
			kind: "primary" as const,
		};
		for (const call of [
			() => orgAdmin(OTHER_ORG).createAddress(create),
			() => orgAdmin(OTHER_ORG).updateAddress({ ...target, status: "active" }),
			() => orgAdmin(OTHER_ORG).deleteAddress(target),
			() => orgAdmin(ORG, ["tedis:read"]).createAddress(create),
		]) {
			await rejectsWith(call(), "FORBIDDEN");
		}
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
		id: RECIPIENT_ID,
		organizationId: ORG,
		tediId: TEDI,
		address: PARTNER,
		createdBy: "user:user-1",
		createdAt: "2026-11-05T10:00:00.000Z",
		revokedAt: null,
		revokedBy: null,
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
				fromAddr: from,
				to: [{ email: "worker@tedix.tech" }],
				subject: "Hello",
			},
		],
	});
	const sendCheck = { tediId: TEDI, actingTediId: TEDI, kind: "send" as const };
	const replyCheck = { ...sendCheck, kind: "reply" as const, threadId: THREAD };

	beforeEach(() => {
		vi.resetAllMocks();
		queries.tedi.mockResolvedValue(tediRow);
		queries.activeSlug.mockResolvedValue("worker");
		queries.listTrusted.mockResolvedValue([row]);
		queries.addTrusted.mockImplementation(async (_db, input) => ({
			recipient: { ...row, ...input },
			created: true,
		}));
		queries.revokeTrusted.mockResolvedValue({
			...row,
			revokedAt: "2026-11-05T11:00:00.000Z",
			revokedBy: "user:user-1",
		});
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

		const sqlite = createMigratedSqlite({ foreignKeys: false });
		try {
			const admin = clientFor({
				...userContext(["settings:manage"]),
				db: createDbClient(createD1Facade(sqlite)),
			});
			const auditRows = () =>
				(
					sqlite
						.prepare(
							"SELECT organization_id, actor_id, actor_type, action, resource_type, resource_id, metadata FROM audit_events ORDER BY rowid",
						)
						.all() as { metadata: string }[]
				).map((event) => ({
					...event,
					metadata: JSON.parse(event.metadata),
				}));

			const { created, recipient } = await admin.addTrustedRecipient({
				tediId: TEDI,
				address: " Partner-Agent@Mail.Example.com",
			});
			expect(created).toBe(true);
			expect(recipient).toMatchObject({
				address: PARTNER,
				createdBy: "user:user-1",
			});
			const added = {
				organization_id: ORG,
				actor_id: "user-1",
				actor_type: "user",
				action: "tedi.email_trusted_recipient.added",
				resource_type: "tedi_email_trusted_recipient",
				resource_id: recipient.id,
				metadata: { tediId: TEDI },
			};
			expect(auditRows()).toEqual([added]);
			await expect(
				admin.addTrustedRecipient({ tediId: TEDI, address: PARTNER }),
			).resolves.toEqual({ created: false, recipient });
			await expect(
				admin.listTrustedRecipients({ tediId: TEDI }),
			).resolves.toEqual({
				recipients: [recipient],
			});
			expect(auditRows()).toEqual([added]);

			const revoke = { tediId: TEDI, recipientId: recipient.id };
			await expect(admin.revokeTrustedRecipient(revoke)).resolves.toMatchObject(
				{
					recipient: { revokedBy: "user:user-1" },
				},
			);
			const revoked = {
				...added,
				action: "tedi.email_trusted_recipient.revoked",
			};
			expect(auditRows()).toEqual([added, revoked]);
			await rejectsWith(admin.revokeTrustedRecipient(revoke), "NOT_FOUND");
			expect(auditRows()).toEqual([added, revoked]);
		} finally {
			sqlite.close();
		}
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
		for (const address of [
			"*@mail.example.com",
			"@mail.example.com",
			"mail.example.com",
		]) {
			await rejectsWith(
				admin.addTrustedRecipient({ tediId: TEDI, address }),
				"BAD_REQUEST",
			);
		}
		expect(queries.addTrusted).not.toHaveBeenCalled();
	});

	it("resolves a send from the caller organization's stored list only", async () => {
		const send = { ...sendCheck, to: [PARTNER] };
		await rejectsWith(
			trustService(OTHER_ORG).resolveTrustedRecipientSend(send),
			"FORBIDDEN",
		);
		await expect(
			trustService().resolveTrustedRecipientSend({
				...sendCheck,
				to: [PARTNER.toUpperCase()],
			}),
		).resolves.toEqual({
			trusted: true,
			reason: "trusted recipient",
			addresses: [PARTNER],
		});
		for (const check of [
			{ ...send, bcc: ["someone@example.com"] },
			{ ...send, actingTediId: "another-tedi" },
		]) {
			await expect(
				trustService().resolveTrustedRecipientSend(check),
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
		queries.thread.mockResolvedValue(threadFrom("stranger@example.com"));
		await expect(
			trustService().resolveTrustedRecipientSend(replyCheck),
		).resolves.toMatchObject({
			trusted: false,
			reason: "untrusted recipient: stranger@example.com",
		});
	});

	it("re-checks the stored list at send and reply time when trustedRecipientsOnly is set", async () => {
		const sender = user(["integrations:manage"]);
		const send = (to: string) =>
			sender.sendEmail({
				tediId: TEDI,
				to: [{ email: to }],
				subject: "Hello",
				text: "Hi",
				trustedRecipientsOnly: true,
			});
		await rejectsWith(send("someone@example.com"), "FORBIDDEN");
		queries.listTrusted.mockResolvedValue([]);
		await rejectsWith(send(PARTNER), "FORBIDDEN");
		queries.listTrusted.mockResolvedValue([row]);
		// Past the trust check, the missing EMAIL binding is the next refusal.
		await expect(send(PARTNER)).rejects.toThrow("EMAIL binding unavailable");

		queries.thread.mockResolvedValue(threadFrom("stranger@example.com"));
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
