import { expect, test } from "vite-plus/test";
import { guestMayUseMemory } from "./guest-memory";

test("a personal tedi brings its memory only where nobody but its owner can read", () => {
	const base = {
		tedi: { id: "tedi-1", scope: "personal", ownerUserId: "ana" },
		workspace: { visibility: "private", ownerUserId: "ana" },
		edges: [{ targetUserId: "ana" }, { targetUserId: "tedi-1" }],
		links: [],
	};
	expect(guestMayUseMemory(base)).toBe(true);
	expect(
		guestMayUseMemory({
			...base,
			edges: [...base.edges, { targetUserId: "ben" }],
		}),
	).toBe(false);
	expect(guestMayUseMemory({ ...base, links: [{ revokedAt: null }] })).toBe(
		false,
	);
	expect(
		guestMayUseMemory({
			...base,
			workspace: { ...base.workspace, visibility: "org" },
		}),
	).toBe(false);
	expect(
		guestMayUseMemory({
			...base,
			workspace: { ...base.workspace, ownerUserId: "ben" },
			edges: [],
		}),
	).toBe(false);
});

test("an organization tedi keeps its memory in an organization workspace", () => {
	expect(
		guestMayUseMemory({
			tedi: { id: "tedi-2", scope: "organization", ownerUserId: null },
			workspace: { visibility: "org", ownerUserId: null },
			edges: [],
			links: [],
		}),
	).toBe(true);
});
