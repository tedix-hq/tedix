import {
	MEMBER_ACTIVITY_INTERVAL_MS,
	recordMemberActivity,
} from "@tedix/db/queries/organization-members";
import type { BaseContext } from "./context";

/** Spares most requests the database round trip; the query throttles the rest. */
const recordedAt = new Map<string, number>();
const MAX_REMEMBERED = 5_000;

/** Note that a signed-in member is using Tedix, without delaying the request. */
export async function noteMemberActivity(context: BaseContext): Promise<void> {
	const member = context.organizationMembership;
	if (context.authType !== "user" || !member?.id || member.status !== "active")
		return;
	const memberId = member.id;
	const now = Date.now();
	// The membership this request already read often shows that none is due.
	const stored = member.lastActiveAt ? Date.parse(member.lastActiveAt) : 0;
	const last = Math.max(recordedAt.get(memberId) ?? 0, stored || 0);
	if (now - last < MEMBER_ACTIVITY_INTERVAL_MS) return;
	if (recordedAt.size >= MAX_REMEMBERED) recordedAt.clear();
	recordedAt.set(memberId, now);
	const write = recordMemberActivity(context.db, memberId).catch((error) => {
		recordedAt.delete(memberId);
		console.warn("[Auth] Failed to record member activity", error);
	});
	if (context.waitUntil) context.waitUntil(write);
	else await write;
}
