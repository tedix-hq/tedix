import { implement } from "@orpc/server";
import { tediEmailContract } from "@tedix/api-contract/contracts/tedi-email";
import {
	type JsonValue,
	JsonValueSchema,
} from "@tedix/api-contract/schemas/common";
import {
	createTediEmailAddress,
	TediEmailAddressConflictError,
	TediEmailAddressInvalidError,
	deleteTediEmailAddress,
	getTediEmailAddressById,
	listTediEmailAddresses,
	listTediEmailAddressRequests,
	updateTediEmailAddressProvisioning,
	updateTediEmailAddressStatus,
} from "@tedix/db/queries/tedi-email/addresses";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	actorLabel,
	assertOrganizationAccess,
	hasEmailProvisioningAuthority,
	requireEmailProvisioningAuthority,
	requireNonTediMailboxAdmin,
	requireTediEmailAccess,
} from "./tedi-email-access";

function normalizeOptionalJsonRecord(
	value: Record<string, unknown> | null | undefined,
): Record<string, JsonValue> | null | undefined {
	if (value == null) return value;
	const parsed = JsonValueSchema.parse(value);
	if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
		throw createError(ErrorCodes.BAD_REQUEST, "Expected a JSON object");
	}
	return parsed;
}

const authed = implement(tediEmailContract)
	.$context<BaseContext>()
	.use(withAuth);

const SHARED_TEDI_EMAIL_DOMAIN = "tedix.tech";
const PLUS_TAG_PATTERN = /^[a-z0-9-]{1,32}$/;

/**
 * Primary and plus addresses on the shared `tedix.tech` domain are tenant
 * self-serve: the local part is derived from the tedi's own slug, so a tenant
 * admin cannot claim another tedi's mailbox. Alias and custom-domain rows
 * stay behind platform provisioning authority.
 */
function isSelfServeSharedAddress(address: {
	kind: string;
	domain: string;
}): boolean {
	return (
		(address.kind === "primary" || address.kind === "plus") &&
		address.domain === SHARED_TEDI_EMAIL_DOMAIN
	);
}

function assertSelfServeAddressShape(input: {
	slug: string;
	kind: "primary" | "plus";
	address: string;
}): void {
	const address = input.address.trim().toLowerCase();
	const at = address.lastIndexOf("@");
	const localPart = at === -1 ? "" : address.slice(0, at);
	const domain = at === -1 ? "" : address.slice(at + 1);
	if (domain !== SHARED_TEDI_EMAIL_DOMAIN) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`A ${input.kind} address must use the ${SHARED_TEDI_EMAIL_DOMAIN} domain; custom domains require platform provisioning`,
		);
	}
	if (input.kind === "primary") {
		if (localPart !== input.slug) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`A primary address must be exactly ${input.slug}@${SHARED_TEDI_EMAIL_DOMAIN}`,
			);
		}
		return;
	}
	const prefix = `${input.slug}+`;
	const tag = localPart.startsWith(prefix)
		? localPart.slice(prefix.length)
		: "";
	if (!PLUS_TAG_PATTERN.test(tag)) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`A plus address must be ${input.slug}+{tag}@${SHARED_TEDI_EMAIL_DOMAIN} with a tag of 1-32 lowercase letters, digits, or hyphens`,
		);
	}
}

async function requireManagedAddress(
	context: BaseContext,
	input: { tediId: string; addressId: string },
) {
	requireNonTediMailboxAdmin(context);
	const tedi = await requireTediEmailAccess(context, input.tediId);
	const existing = await getTediEmailAddressById(context.db, input.addressId);
	if (
		!existing ||
		existing.tediId !== tedi.id ||
		existing.organizationId !== tedi.organizationId
	) {
		throw createError(ErrorCodes.NOT_FOUND, "Email address not found");
	}
	if (!isSelfServeSharedAddress(existing)) {
		requireEmailProvisioningAuthority(context);
	}
	return { tedi, existing };
}

export const listAddresses = authed.listAddresses
	.use(AUTHZ.messagingRead)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediEmailAccess(context, input.tediId);
		const addresses = await listTediEmailAddresses(context.db, {
			tediId: input.tediId,
			organizationId: tedi.organizationId,
			status: input.status ?? "all",
		});
		return { addresses };
	});

export const listAddressRequests = authed.listAddressRequests
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		requireEmailProvisioningAuthority(context);
		const addresses = await listTediEmailAddressRequests(context.db, {
			organizationId: input.organizationId,
			tediId: input.tediId,
			status: input.status ?? "reserved",
			domain: input.domain?.trim().toLowerCase(),
			kind: input.kind,
			limit: input.limit,
		});
		return { addresses, total: addresses.length };
	});

export const createAddress = authed.createAddress
	.use(withAuthorization("tedis:update", "mcp:messaging.write"))
	.handler(async ({ input, context }) => {
		const tedi = await requireTediEmailAccess(context, input.tediId);
		const address = input.address.trim().toLowerCase();
		const selfServeKind = input.kind === "primary" || input.kind === "plus";
		if (selfServeKind) {
			assertSelfServeAddressShape({
				slug: tedi.slug,
				kind: input.kind as "primary" | "plus",
				address,
			});
		}
		const selfServe = selfServeKind && !hasEmailProvisioningAuthority(context);
		const requestedStatus =
			input.status ?? (selfServeKind ? "active" : "reserved");
		if (requestedStatus !== "reserved" && !selfServe) {
			requireEmailProvisioningAuthority(context);
		}
		try {
			const created = await createTediEmailAddress(context.db, {
				tediId: input.tediId,
				organizationId: tedi.organizationId,
				address,
				kind: input.kind,
				status: context.authType === "tedi" ? "reserved" : requestedStatus,
				routingPolicy: normalizeOptionalJsonRecord(
					input.routingPolicy ?? { source: "tedi-email-address-request" },
				),
				createdBy: actorLabel(context),
			});
			return { address: created };
		} catch (err) {
			if (err instanceof TediEmailAddressInvalidError) {
				throw createError(ErrorCodes.BAD_REQUEST, err.message);
			}
			if (err instanceof TediEmailAddressConflictError) {
				throw createError(ErrorCodes.CONFLICT, err.message);
			}
			throw err;
		}
	});

export const updateAddress = authed.updateAddress
	.use(withAuthorization("tedis:update", "mcp:messaging.write"))
	.handler(async ({ input, context }) => {
		const { tedi } = await requireManagedAddress(context, input);
		if (
			input.status === "reserved" &&
			!hasEmailProvisioningAuthority(context)
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A tenant may set an address to active or paused",
			);
		}
		const address = await updateTediEmailAddressStatus(context.db, {
			id: input.addressId,
			tediId: input.tediId,
			organizationId: tedi.organizationId,
			status: input.status,
			routingPolicy: normalizeOptionalJsonRecord(input.routingPolicy),
		});
		if (!address) {
			throw createError(ErrorCodes.NOT_FOUND, "Email address not found");
		}
		return { address };
	});

export const deleteAddress = authed.deleteAddress
	.use(withAuthorization("tedis:update", "mcp:messaging.write"))
	.handler(async ({ input, context }) => {
		const { tedi } = await requireManagedAddress(context, input);
		const removed = await deleteTediEmailAddress(context.db, {
			id: input.addressId,
			tediId: input.tediId,
			organizationId: tedi.organizationId,
		});
		if (!removed) {
			throw createError(ErrorCodes.NOT_FOUND, "Email address not found");
		}
		return { deleted: true, addressId: removed.id, address: removed.address };
	});

export const provisionAddress = authed.provisionAddress
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		requireEmailProvisioningAuthority(context);
		const existing = await getTediEmailAddressById(context.db, input.addressId);
		if (!existing) {
			throw createError(ErrorCodes.NOT_FOUND, "Email address not found");
		}
		assertOrganizationAccess(context, existing.organizationId);
		const address = await updateTediEmailAddressProvisioning(context.db, {
			id: input.addressId,
			status: input.status,
			routingPolicy: normalizeOptionalJsonRecord(input.routingPolicy),
		});
		if (!address) {
			throw createError(ErrorCodes.NOT_FOUND, "Email address not found");
		}
		return { address };
	});
