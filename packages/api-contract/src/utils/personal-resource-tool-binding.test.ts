import { describe, expect, it } from "vite-plus/test";
import {
	personalResourceScopesCover,
	constrainPersonalResourceToolArguments as constrain,
} from "./personal-resource-tool-binding";
import type { OsDerivedAccessEnvelope } from "@tedix/api-contract/schemas/os-collaboration";
const source = {
	workspaceResourceId: "10000000-0000-4000-8000-000000000001",
	workspaceId: "10000000-0000-4000-8000-000000000001",
	providerId: "google",
	resourceType: "calendar",
	providerResourceId: "a",
	connectionScope: "user",
	personalOwnerUserId: "alice",
	connectionInstanceId: "10000000-0000-4000-8000-000000000001",
	delegationId: "10000000-0000-4000-8000-000000000001",
	requiredScopes: ["read"],
	operations: ["read"],
	toolIds: ["list_events"],
} as OsDerivedAccessEnvelope["sources"][number];
const input = {
	binding: {
		operation: "read",
		resourceType: "calendar",
		paths: [["calendarId"]],
	},
	arguments: { calendarId: "a" },
	sources: [source],
	providerId: "google",
	toolId: "list_events",
};
describe("personal provider argument confinement", () => {
	it("confines every resource in a batch and denies mixed accounts", () => {
		const batch = {
			...input,
			binding: { ...input.binding, paths: [["items", "*", "calendarId"]] },
			arguments: { items: [{ calendarId: "a" }, { calendarId: "b" }] },
			sources: [source, { ...source, providerResourceId: "b" }],
		};
		expect(constrain(batch).sources).toHaveLength(2);
		expect(() => constrain({ ...batch, sources: [source] })).toThrow();
		expect(() =>
			constrain({
				...batch,
				sources: [
					source,
					{ ...source, providerResourceId: "b", personalOwnerUserId: "bob" },
				],
			}),
		).toThrow();
		expect(() => constrain({ ...batch, arguments: { items: [] } })).toThrow();
	});
});

it("rejects lookalike scopes that only contain or extend the Google root", () => {
	const root = "https://www.googleapis.com/auth/calendar";
	for (const lookalike of [
		`${root}.evil.example`,
		"https://evil.example.com/https://www.googleapis.com/auth/calendar",
		"https://www.googleapis.com.evil.example/auth/calendar",
		`${root}/../drive`,
	]) {
		expect(personalResourceScopesCover([root], [lookalike])).toBe(false);
		expect(personalResourceScopesCover([lookalike], [root])).toBe(false);
		expect(personalResourceScopesCover([lookalike], [`${root}.readonly`])).toBe(
			false,
		);
	}
});
