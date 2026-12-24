import type { McpSkillEntry } from "@tedix/mcp-shared/skills";
import { expect, it } from "vite-plus/test";
import {
	resolveAdvertisedSkill,
	verifySkillResourceRead,
} from "./skill-verification";

const support = "skill://example/guide/references/notes.md";
const skill: McpSkillEntry = {
	uri: "skill://example/guide/SKILL.md",
	frontmatter: { name: "guide", description: "Example guide" },
	resources: [
		{
			uri: support,
			size: 10,
			// SHA-256 of "secret-one".
			digest:
				"sha256:ea77193cc4e6f18656f3130e296203880c4b9b3772afc855211b82fdd46e9185",
		},
	],
};

it("rejects an unlisted static skill file with an encoded path", () => {
	expect(() =>
		resolveAdvertisedSkill([skill], "skill://example/guide%2fextra.md"),
	).toThrow();
});

it("rejects equal-size tampering without echoing the payload", async () => {
	await verifySkillResourceRead(skill, support, {
		contents: [{ uri: support, text: "secret-one" }],
	});

	const tampered = "secret-two";
	const read = verifySkillResourceRead(skill, support, {
		contents: [{ uri: support, text: tampered }],
	});
	await expect(read).rejects.toThrow();
	await expect(read).rejects.not.toThrow(tampered);
});
