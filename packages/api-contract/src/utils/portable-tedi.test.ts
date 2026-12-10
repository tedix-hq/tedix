import { describe, expect, it } from "vite-plus/test";
import { verifyPortableTediSnapshotFiles } from "./portable-tedi";

const paths = {
	memoryDomains: "snapshot/memory-domains.ndjson",
	memoryFacts: "snapshot/memory-facts.ndjson",
	memoryEdges: "snapshot/memory-edges.ndjson",
	skills: "snapshot/skills.ndjson",
	rationale: "snapshot/rationale.ndjson",
} as const;

async function fixture() {
	const files: Record<string, Uint8Array> = {};
	const sections: Record<
		string,
		{ path: string; sha256: string; count: number }
	> = {};
	for (const [section, path] of Object.entries(paths)) {
		const bytes = new TextEncoder().encode('{"id":"one"}\n');
		files[path] = bytes;
		const digest = new Uint8Array(
			await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)),
		);
		sections[section] = {
			path,
			sha256: Array.from(digest, (part) =>
				part.toString(16).padStart(2, "0"),
			).join(""),
			count: 1,
		};
	}
	const manifest = {
		format: "tedix-tedi-git-bundle",
		version: 1,
		exportedAt: "2026-09-28T02:00:00.000Z",
		sourceTediId: "a4d6765f-786b-446b-b9d1-3573b4330b9a",
		identity: {
			name: "CTO",
			slug: "cto",
			displayName: null,
			personality: null,
			avatar: null,
			timezone: null,
			language: null,
			tags: [],
			installedSkills: [],
			installedPlugins: [],
		},
		bindings: {
			runtimeProfile: null,
			policyPack: null,
			workspaceTemplateSet: null,
			apps: [],
		},
		artifacts: { defaultBranch: "main", head: "b".repeat(40) },
		files: sections,
	};
	return { files, manifest };
}

describe("portable tedi snapshot bytes", () => {
	it("rejects changed bytes even when the NDJSON row count is unchanged", async () => {
		const { files, manifest } = await fixture();
		files[paths.memoryFacts] = new TextEncoder().encode('{"id":"two"}\n');
		await expect(
			verifyPortableTediSnapshotFiles(manifest, files),
		).rejects.toThrow("digest mismatch: memoryFacts");
	});

	it("rejects credential fields without echoing their values", async () => {
		const { files, manifest } = await fixture();
		const bytes = new TextEncoder().encode(
			'{"id":"one","apiKey":"do-not-export"}\n',
		);
		files[paths.skills] = bytes;
		const digest = new Uint8Array(
			await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)),
		);
		manifest.files.skills.sha256 = Array.from(digest, (part) =>
			part.toString(16).padStart(2, "0"),
		).join("");
		await expect(
			verifyPortableTediSnapshotFiles(manifest, files),
		).rejects.toThrow("Credential field in portable tedi: skills[1].apiKey");
	});
});
