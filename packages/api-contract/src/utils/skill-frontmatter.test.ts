import { expect, it } from "vite-plus/test";
import {
	parseSkillFrontmatter,
	replaceSkillInstructionBody,
	skillInstructionBody,
} from "./skill-frontmatter";

it("replaces instructions and description while preserving skill metadata", () => {
	const updated = replaceSkillInstructionBody(
		[
			"---",
			'name: "original-stable-slug"',
			'description: "Old instructions"',
			"capabilities:",
			"  network: false",
			"  mcp: { os: [list_work_items] }",
			"---",
			"",
			"Old instructions",
			"",
		].join("\n"),
		"New instructions.",
		"New instructions.",
	);

	expect(parseSkillFrontmatter(updated)).toEqual({
		name: "original-stable-slug",
		description: "New instructions.",
		capabilities: {
			network: false,
			mcp: { os: ["list_work_items"] },
		},
	});
	expect(skillInstructionBody(updated)).toBe("New instructions.");
});

it("replaces a legacy skill body without adding a file header", () => {
	expect(
		replaceSkillInstructionBody("Old instructions", "New instructions.", "New"),
	).toBe("New instructions.\n");
});

it("does not overwrite a skill whose frontmatter cannot be parsed", () => {
	expect(() =>
		replaceSkillInstructionBody(
			"---\nname: [\n---\n\nOld instructions",
			"New instructions.",
			"New",
		),
	).toThrow("The skill metadata is invalid");
});
