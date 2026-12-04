import { expect, it } from "vite-plus/test";
import { resolveWorkActor, resolveWorkContributor } from "./work-actor";

it("names agents without the machine they ran on", () => {
	const directory = new Map([
		["external_agent:cedar", { name: "Local cedar agents (ada@laptop.test)" }],
	]);
	expect(
		resolveWorkActor(
			{ type: "external_agent", id: "cedar" },
			"Agent",
			directory,
		).name,
	).toBe("Local cedar agents");
	expect(resolveWorkActor(undefined, "Ada (finance)", new Map()).name).toBe(
		"Ada (finance)",
	);
});

it("labels an unlisted contributor's represented person without exposing their ID", () => {
	const actor = {
		type: "system",
		contributor: {
			id: "55555555-5555-4555-8555-555555555555",
			displayName: "Juniper",
			representedUserId: "6eed0046-0000-4000-8000-000000000046",
		},
	};
	expect(resolveWorkContributor(actor, "Agent", new Map()).label).toBe(
		"Juniper for team member",
	);
});
