import { describe, expect, it } from "vite-plus/test";
import {
	type CollabVerifiedIdentity,
	parseCollabPresenceHeader,
	sanitizeCollabPresenceState,
} from "./presence";

const identity: CollabVerifiedIdentity = {
	displayName: "Ada",
	key: "opaque-ada",
	kind: "human",
	role: "owner",
	verified: true,
};

describe("collaboration presence", () => {
	it("fails closed on malformed or unverified room identity", () => {
		expect(parseCollabPresenceHeader(null)).toBeNull();
		expect(parseCollabPresenceHeader("not-json")).toBeNull();
		expect(
			parseCollabPresenceHeader(
				JSON.stringify({ ...identity, verified: false }),
			),
		).toBeNull();
		expect(parseCollabPresenceHeader(JSON.stringify(identity))).toEqual(
			identity,
		);
	});

	it("overwrites identity and removes arbitrary private presence fields", () => {
		const result = sanitizeCollabPresenceState(
			{
				user: { name: "Spoofed", email: "private@example.com" },
				location: {
					surface: "canvas",
					artifactKind: "gadget",
					artifactId: "gadget-1",
					artifactLabel: "Research gadget",
					secret: "never broadcast",
				},
				token: "never broadcast",
			},
			identity,
		);
		expect(result).toEqual({
			user: identity,
			location: {
				surface: "canvas",
				artifactKind: "gadget",
				artifactId: "gadget-1",
				artifactLabel: "Research gadget",
			},
		});
		expect(JSON.stringify(result)).not.toContain("private@example.com");
		expect(JSON.stringify(result)).not.toContain("token");
	});
});
