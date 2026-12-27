/**
 * The signup reviewer queue. Reviewers (`waitlist.list`) and the signup flow's
 * confirmation route read it through the same query, so the flow never says an
 * application is waiting when reviewers cannot see it. Nothing here writes.
 */

import type { DescopeSignupStatus } from "@tedix/api-contract/schemas/descope-webhook";
import type { WaitlistStatusState } from "@tedix/api-contract/schemas/waitlist";
import type { getDescopeManagement } from "../lib/descope-management";
import { createError, ErrorCodes } from "../rpc/orpc";

type Management = NonNullable<ReturnType<typeof getDescopeManagement>>;
export type DescopeUser = NonNullable<
	Awaited<ReturnType<Management["management"]["user"]["search"]>>["data"]
>["users"][number];

/** The review decision. Written by reviewers and member invitations. */
export const WAITLIST_ATTR = "waitlistStatus";
/** A finished application. Written only by the signup flow. */
const SUBMISSION_ATTR = "signupSubmission";

const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const DESCOPE_USER_NOT_FOUND = "E112102";

/**
 * A person whose finished application has no decision yet. A blank status or a
 * verified email is not an application, and an agent never has one.
 */
function isApplicant(user: DescopeUser): boolean {
	const attributes = user.customAttributes;
	if (attributes?.entityType === "tedi") return false;
	const status = attributes?.[WAITLIST_ATTR];
	if (status === "approved" || status === "rejected") return false;
	return (
		status === "pending" ||
		(attributes?.[SUBMISSION_ATTR] === "submitted" &&
			user.verifiedPhone === true)
	);
}

/** `unset` alone provides no evidence that the user applied. */
export function waitlistStatusOf(user: DescopeUser): WaitlistStatusState {
	const stored = user.customAttributes?.[WAITLIST_ATTR];
	if (stored === "pending" || stored === "approved" || stored === "rejected") {
		return stored;
	}
	return isApplicant(user) ? "pending" : "unset";
}

/** Every user with one attribute value, or an error. Never a partial list. */
async function searchByAttribute(
	mgmt: Management,
	attribute: string,
	value: string,
	userId?: string,
): Promise<DescopeUser[]> {
	const found = new Map<string, DescopeUser>();
	for (let page = 0; page < MAX_PAGES; page++) {
		const resp = await mgmt.management.user.search({
			limit: PAGE_SIZE,
			page,
			sort: [{ field: "createdTime", desc: true }],
			customAttributes: { [attribute]: value },
			...(userId ? { userIds: [userId] } : {}),
		});
		if (!resp.ok || !resp.data) {
			throw createError(
				ErrorCodes.BAD_GATEWAY,
				resp.error?.errorMessage ?? "Failed to search Descope users",
			);
		}
		const total: unknown = resp.data.total;
		// Descope omits the array when nothing matches.
		const users = resp.data.users ?? [];
		if (
			typeof total !== "number" ||
			!Number.isSafeInteger(total) ||
			total < 0 ||
			!Array.isArray(users) ||
			users.length !==
				Math.max(0, Math.min(PAGE_SIZE, total - page * PAGE_SIZE)) ||
			users.some((user) => user.customAttributes?.[attribute] !== value)
		) {
			throw createError(
				ErrorCodes.BAD_GATEWAY,
				"Descope returned an invalid signup queue page",
			);
		}
		for (const user of users) found.set(user.userId, user);
		if ((page + 1) * PAGE_SIZE < total) continue;
		if (found.size !== total) {
			// A signup moved the pages while they were read, so one may be missing.
			throw createError(
				ErrorCodes.BAD_GATEWAY,
				"The signup queue changed while it was read. Try again.",
			);
		}
		return [...found.values()];
	}
	throw createError(
		ErrorCodes.BAD_GATEWAY,
		"The signup queue is too long to read completely",
	);
}

/**
 * Undecided applications, newest first. Descope cannot express "no decision
 * yet" across both attributes, so decided people are dropped here, before the
 * caller takes a page. `userId` narrows the same query to one person.
 */
export async function readSignupQueue(
	mgmt: Management,
	userId?: string,
): Promise<DescopeUser[]> {
	const byId = new Map<string, DescopeUser>();
	for (const [attribute, value] of [
		[WAITLIST_ATTR, "pending"],
		[SUBMISSION_ATTR, "submitted"],
	] as const) {
		// The later search is the newer record when a decision lands in between.
		for (const user of await searchByAttribute(mgmt, attribute, value, userId))
			byId.set(user.userId, user);
	}
	return [...byId.values()]
		.filter(isApplicant)
		.sort(
			(a, b) =>
				(b.createdTime ?? 0) - (a.createdTime ?? 0) ||
				a.userId.localeCompare(b.userId),
		);
}

/** Where one person's application stands, for the signup flow. */
export async function readSignupStatus(
	mgmt: Management,
	userId: string,
): Promise<DescopeSignupStatus> {
	const queue = await readSignupQueue(mgmt, userId);
	// Read the person last: a decision made since the search wins.
	const resp = await mgmt.management.user.loadByUserId(userId);
	if (!resp.ok || !resp.data) {
		if (resp.error?.errorCode === DESCOPE_USER_NOT_FOUND) return "not_visible";
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			resp.error?.errorMessage ?? "Failed to load the Descope user",
		);
	}
	const status = waitlistStatusOf(resp.data);
	if (status === "approved" || status === "rejected") return status;
	return queue.some((user) => user.userId === userId)
		? "in_queue"
		: "not_visible";
}
