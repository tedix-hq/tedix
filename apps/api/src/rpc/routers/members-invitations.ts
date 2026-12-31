import { upsertUserForExternalIdentity } from "@tedix/db/queries/users";
import { SHARED_TEDI_EMAIL_DOMAIN } from "@tedix/api-contract/schemas/tedi-email";
import { assertDescopeOk } from "@tedix/auth/descope";
import { ROLE_METADATA } from "@tedix/auth/rbac-definitions";
import {
	AlreadyActiveMemberError,
	acceptInvite,
	inviteMember as inviteMemberD1,
} from "@tedix/db/queries/organization-members";
import { getMemberById } from "@tedix/db/queries/member-reads";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getOsShareCreatorName } from "@tedix/db/queries/os-share-guests";
import { getActiveTediEmailAddressByAddress } from "@tedix/db/queries/tedi-email/addresses";
import { getDescopeManagement } from "../../lib/descope-management";
import {
	assertCanAssignRole,
	assertInvitationAddressedToCaller,
	assertInvitationLinkTarget,
	requireAdminOrOwner,
} from "../../lib/member-roles";
import { sendTransactionalEmail } from "../../lib/email";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { descopeTenantRolesForMemberRole } from "../../services/membership-reconciliation";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { authedMembersOs, formatMemberResponse } from "./members-common";
import { requireOrganizationAccess } from "./members-guards";

/**
 * D1 reports a uniqueness violation through a Drizzle wrapper. It must be
 * translated at this HTTP boundary; otherwise the oRPC client receives an
 * untyped 500 body and reports the misleading "Malformed Orpc Error Response".
 */
function isD1ConstraintError(error: unknown): boolean {
	for (let cursor = error; cursor instanceof Error; cursor = cursor.cause) {
		if (
			/unique constraint|constraint failed|SQLITE_CONSTRAINT/i.test(
				cursor.message,
			)
		) {
			return true;
		}
	}
	return false;
}

const INVITATION_LINK_SECONDS = 7 * 24 * 60 * 60;

/** Names are typed by people, so keep each on one line of ordinary length. */
const emailName = (name: string) =>
	name.replace(/\s+/g, " ").trim().slice(0, 100);

async function sendInvitationEmail(
	env: Pick<CloudflareEnv, "EMAIL" | "SHARE_EMAIL_FROM">,
	invitation: {
		to: string;
		organizationName: string;
		inviterName: string | null;
		role: keyof typeof ROLE_METADATA;
		url: string;
	},
): Promise<void> {
	const organization = emailName(invitation.organizationName);
	const inviter = emailName(invitation.inviterName ?? "");
	const invited = inviter
		? `${inviter} invited you to join ${organization} on Tedix.`
		: `You are invited to join ${organization} on Tedix.`;
	const { label, description } = ROLE_METADATA[invitation.role];
	await sendTransactionalEmail(
		env,
		{
			from: { email: env.SHARE_EMAIL_FROM, name: "Tedix" },
			to: [{ email: invitation.to }],
			subject: inviter
				? `${inviter} invited you to ${organization} on Tedix`
				: `Your invitation to ${organization} on Tedix`,
			text: `${invited}\n\nTedix gives teams and AI agents a shared place for projects, tasks, documents and apps.\n\nYour role: ${label}. ${description}\nYour team sees your name, email address, role and when you were last active.\n\nAccept the invitation:\n${invitation.url}\n\nThe link works once and for 7 days. After that, it asks you to sign in with this email address. If you did not expect this invitation, ignore this email.`,
		},
		{ throwOnFailure: true },
	);
}

/**
 * Contract-based invite member procedure
 */
export const inviteMemberContract = authedMembersOs.inviteMember
	.use(withAuthorization("team:manage", "team:write"))
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, email, role } = input;

		// Require admin/owner role
		await requireOrganizationAccess(context, organizationId);
		requireAdminOrOwner(context);

		// Prevent escalation: cannot invite at a role higher than the caller's
		// (an admin must not be able to mint an owner).
		assertCanAssignRole(context, role);

		// Our own mail intake rejects every unregistered address on this domain.
		// Descope still reports such an invitation as sent, and later emails to the
		// rejected address did not arrive either, so refuse before sending one.
		if (
			email.trim().toLowerCase().endsWith(`@${SHARED_TEDI_EMAIL_DOMAIN}`) &&
			!(await getActiveTediEmailAddressByAddress(db, email))
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`No invitation was sent: ${email} is not an active tedi email address, so it can't receive mail. Add the address to the tedi first.`,
			);
		}

		const actor = auditActor(context);
		// Retain the initiating principal before D1 or provider side effects.
		await emitAuditEvent(db, {
			organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "member.invite_requested",
			resourceType: "organization_member",
			metadata: { ...actor.actorMetadata, email, role },
		});

		// Create pending membership in D1 (primary store). A concurrent invite can
		// still race the email lookup in the query layer; return an oRPC conflict
		// that the UI can render instead of leaking a raw D1 500.
		const member = await inviteMemberD1(
			db,
			organizationId,
			email,
			role,
			actor.actorId,
		).catch((error: unknown) => {
			if (error instanceof AlreadyActiveMemberError) {
				throw createError(
					ErrorCodes.CONFLICT,
					`${email} is already an active member of this organization.`,
				);
			}
			if (isD1ConstraintError(error)) {
				throw createError(
					ErrorCodes.CONFLICT,
					"An invitation for this member is already being created. Refresh and try again.",
				);
			}
			throw error;
		});

		await emitAuditEvent(db, {
			organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "member.invitation_created",
			resourceType: "organization_member",
			resourceId: member.id,
			metadata: { ...actor.actorMetadata, email, role, status: member.status },
		});

		// Invite the user in Descope when configured.
		//
		// `invite` creates a Descope invitation; Tedix emails its sign-in link.
		// An already active Descope user cannot receive another Descope invitation,
		// so OS also exposes a sign-in recovery path for the still-pending D1 row.
		// `addTenantRoles` covers both new and pre-existing identities idempotently.
		const organization = await getOrganizationById(db, organizationId);
		if (!organization)
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		const { descopeTenantId } = organization;
		let joinUrl: string | undefined;
		if (descopeTenantId) {
			const mgmt = getDescopeManagement(context.env);
			if (mgmt) {
				// Tedix sends this email itself: the sign-in provider's own mailer has
				// one fixed text that names neither the organization nor the sender.
				// The link opens OS's `/invite` page, which verifies the one-time
				// token in `t` before the broker establishes the product session. It
				// uses OS_URL because production and local share one Descope project.
				const osBase = context.env.OS_URL || "https://os.tedix.dev";
				const inviteUrl = new URL("/invite", `${osBase.replace(/\/+$/, "")}/`);
				// Descope authenticates the email address but does not select a tenant
				// for an invitation response. Carry only the server-authorized target;
				// acceptance still proves that target against the verified caller.
				inviteUrl.searchParams.set("member_id", member.id);
				inviteUrl.searchParams.set("tenant_id", descopeTenantId);
				assertDescopeOk(
					await mgmt.management.user.invite(email, {
						email,
						userTenants: [
							{
								tenantId: descopeTenantId,
								roleNames: descopeTenantRolesForMemberRole(role),
							},
						],
						sendMail: false,
						sendSMS: false,
					}),
					"user.invite",
				);
				assertDescopeOk(
					await mgmt.management.user.addTenantRoles(
						email,
						descopeTenantId,
						descopeTenantRolesForMemberRole(role),
					),
					"user.addTenantRoles",
				);
				// An admin inviting a teammate IS the approval decision. But the
				// signup gate lives in the Descope sign-up-or-in flow keyed on the
				// `waitlistStatus` custom attribute, and `user.invite` leaves it
				// unset — which falls into the flow's Else branch ("Waitlist
				// Pending"). Without this, every invited member is bounced at login
				// holding a perfectly valid invite. See docs/engineering/platform/auth.md (waitlist gate).
				assertDescopeOk(
					await mgmt.management.user.updateCustomAttribute(
						email,
						"waitlistStatus",
						"approved",
					),
					"user.updateCustomAttribute",
				);
				// The same page without the emailed token: it asks for a sign-in with
				// the invited address, so it is safe for an admin to pass on.
				joinUrl = inviteUrl.toString();
				const link = await mgmt.management.user.generateEmbeddedLink(
					email,
					undefined,
					INVITATION_LINK_SECONDS,
				);
				assertDescopeOk(link, "user.generateEmbeddedLink");
				if (!link.data?.token)
					throw new Error("Descope returned no invitation token");
				inviteUrl.searchParams.set("t", link.data.token);
				await sendInvitationEmail(context.env, {
					to: email,
					organizationName: organization.name,
					role,
					inviterName:
						actor.actorType === "user" ||
						actor.actorType === "tedi" ||
						actor.actorType === "external_agent"
							? await getOsShareCreatorName(db, {
									organizationId,
									createdByKind: actor.actorType,
									createdById: actor.actorId,
								})
							: null,
					url: inviteUrl.toString(),
				});
			}
		}

		return {
			data: formatMemberResponse(member),
			...(joinUrl ? { inviteUrl: joinUrl } : {}),
		};
	});

/**
 * Contract-based accept invitation procedure
 */
export const acceptInvitationContract = authedMembersOs.acceptInvitation
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Invitation acceptance is identity-bound; the handler verifies the link target and invitation email against the human caller.",
			},
			"team:read",
		),
	)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { memberId, descopeUserId, name, avatarUrl } = input;

		const identity = assertInvitationLinkTarget(context, descopeUserId);

		// Get pending invitation
		const invitation = await getMemberById(db, memberId);

		if (!invitation) {
			throw createError(ErrorCodes.NOT_FOUND, "Invitation not found");
		}

		assertInvitationAddressedToCaller(context, invitation.email);

		// Acceptance can be retried safely after D1 has been updated but tenant
		// selection or the browser session broker was interrupted. It remains
		// strictly identity- and email-bound above; an active row for any other
		// account is never disclosed or accepted here.
		if (
			invitation.status === "active" &&
			invitation.descopeUserId === descopeUserId
		) {
			return {
				data: formatMemberResponse(invitation),
			};
		}

		if (invitation.status !== "invited") {
			throw createError(
				ErrorCodes.CONFLICT,
				"Invitation has already been accepted or is no longer valid",
			);
		}

		try {
			const user = await upsertUserForExternalIdentity(db, {
				identity,
				email: invitation.email,
				name: name ?? null,
			});
			const member = await acceptInvite(db, memberId, user.id, {
				name: user.name ?? undefined,
				avatarUrl,
			});

			return {
				data: formatMemberResponse(member),
			};
		} catch (error) {
			console.error("[Teams] Accept invitation failed", {
				exception: safeExceptionTopology(error),
			});
			if (isD1ConstraintError(error)) {
				throw createError(
					ErrorCodes.CONFLICT,
					"We could not link this invitation to your account. Sign in with the invited email address.",
				);
			}
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to accept invitation",
			);
		}
	});
