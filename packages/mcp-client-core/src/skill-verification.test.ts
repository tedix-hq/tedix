import type { McpSkillEntry } from "@tedix/mcp-shared/skills";
import { describe, expect, it } from "vite-plus/test";
import {
	resolveAdvertisedSkill,
	verifySkillResourceRead,
} from "./skill-verification";

const root = "skill://example/guide/SKILL.md";
const support = "skill://example/guide/references/Q%26A.md";
const markdown =
	'---\nname: guide\ndescription: "Read safely"\nmetadata:\n  tags: [one, two]\n---\n\n# Guide\n';
const frontmatter = {
	name: "guide",
	description: "Read safely",
	metadata: { tags: ["one", "two"] },
};

async function manifest(
	files: Record<string, string | Uint8Array> = { [root]: markdown },
): Promise<McpSkillEntry> {
	const resources = [];
	for (const [uri, content] of Object.entries(files)) {
		const bytes =
			typeof content === "string"
				? new TextEncoder().encode(content)
				: new Uint8Array(content);
		const hash = await crypto.subtle.digest("SHA-256", bytes);
		resources.push({
			uri,
			size: bytes.byteLength,
			digest: `sha256:${Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("")}`,
		});
	}
	return { uri: root, frontmatter, resources };
}

function textResult(uri: string, text: string) {
	return { contents: [{ uri, text }] };
}

describe("advertised skill resolution", () => {
	it("rejects unlisted static files before a fetch, including encoded paths", async () => {
		const skill = await manifest();
		for (const uri of [
			"skill://example/guide/extra.md",
			"skill://example/guide%2fextra.md",
			"skill://example/guide/nested%2f..%2fextra.md",
		]) {
			expect(() => resolveAdvertisedSkill([skill], uri)).toThrow(
				"unlisted resource",
			);
		}
	});
});

describe("skill resource verification", () => {
	it("rejects equal-size tampering without echoing secret payloads", async () => {
		const skill = await manifest({ [root]: markdown, [support]: "secret-one" });
		await expect(
			verifySkillResourceRead(
				skill,
				support,
				textResult(support, "secret-two"),
			),
		).rejects.toThrow(/^Skill verification failed: digest$/);
	});
});
