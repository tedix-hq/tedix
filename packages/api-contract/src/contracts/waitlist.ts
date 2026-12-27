import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
/**
 * Waitlist Contract for oRPC
 *
 * Tedix-native admin surface for the onboarding waitlist gate. The gate itself
 * is owned by the Descope `sign-up-or-in` flow, the application it saves and the
 * `waitlistStatus` decision (see `docs/engineering/platform/auth.md`); these tools
 * let operators inspect applications and set decisions from the Tedix admin
 * surface instead of the raw Descope management passthrough.
 *
 * Proc names are chosen so the schema-sync projector derives the intended
 * verb-first tool ids: `list` → `list_waitlist`, `getWaitlistStatus` →
 * `get_waitlist_status`, `updateWaitlistStatus` → `update_waitlist_status`.
 */

import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import {
	ListWaitlistInputSchema,
	ListWaitlistResponseSchema,
	UpdateWaitlistStatusInputSchema,
	UpdateWaitlistStatusResponseSchema,
	WaitlistUserRefSchema,
	WaitlistUserSchema,
} from "../schemas/waitlist";

export const waitlistContract = oc
	.route({ tags: ["waitlist"], prefix: "/waitlist" })
	.errors(baseErrors)
	.router({
		/**
		 * List the waitlist queue — Descope users projected with their
		 * normalized waitlist status. Platform-admin only.
		 * GET /waitlist
		 */
		list: oc
			.route({
				method: "GET",
				path: "" as `/${string}`,
				summary: "List the onboarding waitlist",
				description:
					"List Descope users with their waitlist status (pending/approved/rejected/unset). Filter by pending to list every finished signup that still needs a decision. Platform-admin only.",
				mcp: { audience: "platform" },
			})
			.input(ListWaitlistInputSchema)
			.output(ListWaitlistResponseSchema),

		/**
		 * Read one user's waitlist status by userId or loginId. Platform-admin only.
		 * GET /waitlist/status
		 */
		getWaitlistStatus: oc
			.route({
				method: "GET",
				path: "/status",
				summary: "Get a user's waitlist status",
				description:
					"Read a single Descope user's waitlist status and onboarding signals (tenant count, account status). Identify by userId or loginId. Platform-admin only.",
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(WaitlistUserRefSchema)
			.output(WaitlistUserSchema),

		/**
		 * Set one user's waitlist status. `approved` unblocks the sign-up flow.
		 * Platform-admin only.
		 * PATCH /waitlist/status
		 */
		updateWaitlistStatus: oc
			.route({
				method: "PATCH",
				path: "/status",
				summary: "Set a user's waitlist status",
				description:
					"Set a Descope user's waitlist decision to approved or rejected. A pending request confirms an existing pending status without writing. Setting approved lets the user in, and is refused while a signup applicant has no verified phone number. Identify by userId or loginId. Platform-admin only. Decision writes are audited.",
				mcp: { kind: "destructive", audience: "platform" },
			})
			.input(UpdateWaitlistStatusInputSchema)
			.output(UpdateWaitlistStatusResponseSchema),
	});
