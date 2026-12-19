import { createMcpServer } from "@tedix/mcp-shared/server";
import { mountMcp } from "@tedix/mcp-shared/transport";
import type { CmsSandbox } from "../sandbox";
import { describe, expect, it, vi } from "vite-plus/test";
import { CMS_TEMPLATE_SLUGS } from "../template-policy";
import { TEMPLATE_SNAPSHOTS } from "../template-snapshot";

import { diffTemplate, resyncTemplate } from "./template-sync";
import type { SiteBuilderToolContext } from "./tools-shared";
import { registerTemplateSyncTools } from "./tools-template-sync";

async function callTool(name: string, args: object, sandbox?: CmsSandbox) {
	const server = createMcpServer({ name: "template-sync-test", version: "1" });
	registerTemplateSyncTools(server, {
		sandbox,
		orgSlug: "test-org",
		isPlatformAdmin: true,
	} as SiteBuilderToolContext);

	const response = await mountMcp(
		server,
		new Request("https://test.local/mcp", {
			method: "POST",
			headers: {
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		}),
	);
	const body = await response.text();
	const payload = response.headers
		.get("Content-Type")
		?.includes("text/event-stream")
		? body
				.split("\n")
				.find((line) => line.startsWith("data:"))
				?.slice(5)
		: body;
	return JSON.parse(payload ?? "null");
}

it.each([
	["theme_fleet_status", "orgs", { orgs: Array(101).fill("test-org") }],
	["theme_fleet_status", "orgs.0", { orgs: ["a".repeat(101)] }],
	[
		"theme_resync_template",
		"paths",
		{ scope: "files", paths: Array(201).fill("astro.config.mjs") },
	],
	[
		"theme_resync_template",
		"paths.0",
		{ scope: "files", paths: ["a".repeat(1025)] },
	],
])("rejects oversized %s input at %s", async (name, path, args) => {
	expect(await callTool(name, args)).toMatchObject({
		result: {
			isError: true,
			structuredContent: {
				error: "input_validation_error",
				issues: [{ path }],
			},
		},
	});
});

const deployRoot = "/tmp/tedix-cms-deploy-test";
const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

function createSandbox(initial: Record<string, string> = {}) {
	const files = new Map(Object.entries(initial));
	const directories = new Set(["/workspace", deployRoot]);
	return {
		sandbox: {
			async mkdir(path: string, { recursive }: { recursive?: boolean } = {}) {
				if (!recursive && !directories.has(parentOf(path)))
					throw new Error(`Missing parent directory: ${path}`);
				directories.add(path);
			},
			async deleteFile(path: string) {
				files.delete(path);
			},
			async readFile(path: string) {
				const content = files.get(path);
				if (content === undefined) throw new Error(`Missing file: ${path}`);
				return { content, size: new TextEncoder().encode(content).byteLength };
			},
			async writeFile(path: string, content: string) {
				if (!directories.has(parentOf(path)))
					throw new Error(`Missing directory for file: ${path}`);
				files.set(path, content);
			},
		} as unknown as CmsSandbox,
		files,
	};
}

it("returns a tool error at the sandbox timeout if resync stalls", async () => {
	const { sandbox } = createSandbox();
	const writeFile = vi
		.spyOn(sandbox, "writeFile")
		.mockImplementation(() => new Promise(() => {}));
	vi.useFakeTimers();
	try {
		const onResult = vi.fn();
		void callTool("theme_resync_template", {}, sandbox).then(onResult);

		await vi.advanceTimersByTimeAsync(24_999);
		expect(writeFile).toHaveBeenCalled();
		expect(onResult).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(onResult.mock.lastCall?.[0]).toMatchObject({
			result: {
				isError: true,
				content: [{ text: expect.stringContaining("timed out after 25000ms") }],
			},
		});
	} finally {
		vi.useRealTimers();
	}
});

describe("template-aware snapshot sync", () => {
	it.each(["locked", "all", "files"] as const)(
		"preserves unrelated tenant files during %s resync",
		async (scope) => {
			const path = "/workspace/src/components/TenantCustom.astro";
			const content = "<section>Tenant-authored component</section>";
			const { sandbox, files } = createSandbox({ [path]: content });
			await resyncTemplate(sandbox, {
				scope,
				confirm: true,
				paths: ["astro.config.mjs"],
			});
			expect(files.get(path)).toBe(content);
			expect(files.get("/workspace/astro.config.mjs")).toBe(
				TEMPLATE_SNAPSHOTS.tedix!["astro.config.mjs"],
			);
		},
	);
	it("keeps authored and absent marketing presentation out of locked sync and drift", async () => {
		const hero = "/workspace/src/components/blocks/Hero.astro";
		const shell = "/workspace/src/layouts/Base.astro";
		const { sandbox, files } = createSandbox({ [hero]: "<TenantHero />" });
		await resyncTemplate(sandbox, {
			scope: "locked",
			templateSlug: "marketing",
		});
		expect(files.get(hero)).toBe("<TenantHero />");
		expect(files.has(shell)).toBe(false);
		await expect(
			diffTemplate(sandbox, "locked", "marketing"),
		).resolves.toMatchObject({
			clean: true,
		});
	});

	it.each(["locked", "all", "files"] as const)(
		"refuses a %s marketing resync over a site built from the retired marketing starter",
		async (scope) => {
			const initial = {
				"/workspace/src/layouts/BaseMarketing.astro": "<Retired />",
			};
			const { sandbox, files } = createSandbox(initial);
			await expect(
				resyncTemplate(sandbox, {
					scope,
					confirm: true,
					paths: ["astro.config.mjs"],
					templateSlug: "marketing",
				}),
			).rejects.toThrow("retired Tedix marketing starter");
			expect(Object.fromEntries(files)).toEqual(initial);
		},
	);

	it("cleans pristine old starter files but preserves edited ones during explicit initialization", async () => {
		const hero = "src/components/blocks/Hero.astro";
		const contact = "/workspace/src/components/blocks/Contact.astro";
		const { sandbox, files } = createSandbox({
			[`/workspace/${hero}`]: TEMPLATE_SNAPSHOTS.marketing![hero]!,
			[contact]: "<TenantContact />",
		});
		await resyncTemplate(sandbox, {
			scope: "all",
			confirm: true,
			templateSlug: "tedix",
		});
		expect(files.has(`/workspace/${hero}`)).toBe(false);
		expect(files.get(contact)).toBe("<TenantContact />");
	});

	it.each(CMS_TEMPLATE_SLUGS)(
		"refreshes %s build dependencies in a fresh private deploy root",
		async (templateSlug) => {
			const authoringLockfile = "/workspace/bun.lock";
			const { sandbox, files } = createSandbox({
				[authoringLockfile]: "tenant lockfile",
			});
			await resyncTemplate(sandbox, {
				scope: "locked",
				templateSlug,
				workspace: deployRoot,
			});
			const snapshot = TEMPLATE_SNAPSHOTS[templateSlug]!;
			for (const path of [
				"bun.lock",
				"patches/emdash@1.8.0.patch",
				"src/auth/descope-jwt-boundary.ts",
			]) {
				await expect(
					sandbox.readFile(`${deployRoot}/${path}`),
				).resolves.toMatchObject({ content: snapshot[path] });
			}
			expect(files.has(`${deployRoot}/cms.config.mjs`)).toBe(
				templateSlug !== "tedix",
			);
			expect(
				[...files].filter(([path]) => path.startsWith("/workspace/")),
			).toEqual([[authoringLockfile, "tenant lockfile"]]);
		},
	);
});
