import { strict as assert } from "node:assert";
import {
	deriveTediArtifactResourceDescriptors,
	registerTediArtifactResources,
} from "./tedi-artifact-resources";

// Different listing shapes can refer to the same file.
assert.deepEqual(
	deriveTediArtifactResourceDescriptors({
		files: [
			".r2/large-blob.note",
			{ path: "repo/src/index.ts" },
			{ name: "SOUL.md" },
			{ path: ".r2/large-blob.note" },
			{},
			null,
			"",
		],
	}).map((descriptor) => descriptor.path),
	[".r2/large-blob.note", "repo/src/index.ts", "SOUL.md"],
);

// Listings are capped at 200 descriptors.
assert.equal(
	deriveTediArtifactResourceDescriptors({
		files: Array.from({ length: 250 }, (_, i) => `state/file-${i}.md`),
	}).length,
	200,
);

// Missing/failed listings derive no resources.
assert.deepEqual(deriveTediArtifactResourceDescriptors(null), []);
assert.deepEqual(deriveTediArtifactResourceDescriptors({ files: "nope" }), []);

const bodies: Record<string, string> = {
	"memory/MEMORY.md": "# Memory\n\nFacts.",
	"state/cursor.JSON": '{"cursor":42}',
};
const reads: Array<{ path: string; maxChars?: number }> = [];
const listings: Array<{ prefix?: string; limit?: number }> = [];
const tools = {
	listArtifactFiles: async (input: { prefix?: string; limit?: number }) => {
		listings.push(input);
		return { ok: true, files: Object.keys(bodies) };
	},
	readArtifactFile: async (input: { path: string; maxChars?: number }) => {
		reads.push({ path: input.path, maxChars: input.maxChars });
		const content = bodies[input.path];
		return content === undefined
			? { ok: false, error: "not_found" }
			: { ok: true, content };
	},
};

type Registered = {
	uriOrTemplate: unknown;
	cb: (...args: unknown[]) => Promise<{
		contents: Array<{ uri: string; mimeType?: string; text: string }>;
	}>;
};

function stubServer() {
	const registered: Registered[] = [];
	return {
		registered,
		server: {
			registerResource(
				_name: string,
				uriOrTemplate: unknown,
				_config: unknown,
				cb: Registered["cb"],
			) {
				registered.push({ uriOrTemplate, cb });
				return {};
			},
		} as unknown as Parameters<typeof registerTediArtifactResources>[0],
	};
}

// Listing advertises the files without reading their bodies.
{
	const { server, registered } = stubServer();
	await registerTediArtifactResources(server, tools, "resources/list");
	assert.deepEqual(listings, [{ limit: 200 }]);
	assert.equal(reads.length, 0);
	const [template, ...statics] = registered;
	assert.notEqual(typeof template!.uriOrTemplate, "string");
	assert.deepEqual(
		statics.map((entry) => entry.uriOrTemplate),
		["artifact:///memory/MEMORY.md", "artifact:///state/cursor.JSON"],
	);
	// The static resource callback lazily reads the full body.
	const result = await statics[1]!.cb();
	assert.deepEqual(result.contents, [
		{
			uri: "artifact:///state/cursor.JSON",
			mimeType: "application/json",
			text: '{"cursor":42}',
		},
	]);
	assert.deepEqual(reads, [{ path: "state/cursor.JSON", maxChars: undefined }]);
}

// resources/read: no listing, no eager reads — only the I/O-free template,
// which resolves any repo path (listed or not) via one lazy read.
{
	listings.length = 0;
	reads.length = 0;
	const { server, registered } = stubServer();
	await registerTediArtifactResources(server, tools, "resources/read");
	assert.deepEqual(listings, []);
	assert.equal(reads.length, 0);
	assert.equal(registered.length, 1);
	const template = registered[0]!;
	const result = await template.cb(new URL("artifact:///memory/MEMORY.md"), {
		file_path: "memory/MEMORY.md",
	});
	assert.deepEqual(result.contents, [
		{
			uri: "artifact:///memory/MEMORY.md",
			mimeType: "text/markdown",
			text: "# Memory\n\nFacts.",
		},
	]);
	// Array-valued template variables join into a path.
	const joined = await template.cb(new URL("artifact:///state/cursor.JSON"), {
		file_path: ["state", "cursor.JSON"],
	});
	assert.equal(joined.contents[0]!.text, '{"cursor":42}');
	// A missing file fails loudly through the template too.
	await assert.rejects(
		template.cb(new URL("artifact:///gone.md"), { file_path: "gone.md" }),
		/gone\.md/,
	);
}

// resources/templates/list: template only, zero I/O.
{
	listings.length = 0;
	reads.length = 0;
	const { server, registered } = stubServer();
	await registerTediArtifactResources(
		server,
		tools,
		"resources/templates/list",
	);
	assert.deepEqual(listings, []);
	assert.equal(reads.length, 0);
	assert.equal(registered.length, 1);
	assert.notEqual(typeof registered[0]!.uriOrTemplate, "string");
}

// A failed listing registers only the template (empty list still serves).
{
	const { server, registered } = stubServer();
	await registerTediArtifactResources(
		server,
		{
			listArtifactFiles: async () => {
				throw new Error("Artifacts unavailable");
			},
			readArtifactFile: tools.readArtifactFile,
		},
		"resources/list",
	);
	assert.equal(registered.length, 1);
	assert.notEqual(typeof registered[0]!.uriOrTemplate, "string");
}
