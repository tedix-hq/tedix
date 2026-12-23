// @vitest-environment node
import { describe, expect, it } from "vite-plus/test";
import {
	collectAuthorizedReturnOrigins,
	type DirectoryWorkspaceRecord,
	getLauncherReturnTarget,
	isReturnTargetAuthorized,
	parseAuthorizedTenantReturnTarget,
	parseLauncherNextPath,
} from "./launcher-routing";

it.each(["https://os.tedix.dev/", "https://evil.example/"])(
	"rejects non-tenant host %s for OS self-links",
	(target) => {
		expect(parseAuthorizedTenantReturnTarget(target)).toBeNull();
	},
);

it.each([
	"http://acme.os.tedix.dev/",
	"https://user:pass@acme.os.tedix.dev/",
	"https://acme.os.tedix.dev:8443/",
	"javascript:alert(1)",
	"data:text/html,<script>1</script>",
	"not a url",
])("rejects unsafe return target %s", (target) => {
	expect(
		getLauncherReturnTarget(`?returnTo=${encodeURIComponent(target)}`),
	).toBeNull();
});

it.each([
	"//evil.example/x",
	"/\\evil.example",
	"/\t/evil.example",
	"/\n/evil.example",
	"/\r/evil.example",
	"/outputs/\x00",
	"/outputs/\x7f",
	"https://evil.example/",
	"outputs/abc",
	"/account/organizations",
	"/auth/session-broker/start",
	"/",
])("rejects %s as a next path", (value) => {
	expect(parseLauncherNextPath(value)).toBeNull();
});

describe("directory-backed returnTo authorization", () => {
	const workspaces: DirectoryWorkspaceRecord[] = [
		{
			org: {
				organizationId: "1",
				slug: "acme",
				name: "Acme",
				descopeTenantId: "T-acme",
				provisionComplete: true,
			},
			surfaces: [
				{
					surface: "os",
					provisioned: true,
					canonicalUrl: "https://acme.os.tedix.dev/",
					handoffUrl:
						"https://acme.os.tedix.dev/auth/session-broker/start?tenant_id=T-acme&redirect_to=%2F",
				},
				{
					surface: "mcp",
					provisioned: true,
					canonicalUrl: "https://acme.mcp.tedix.dev/mcp",
					handoffUrl: null,
				},
			],
		},
		{
			org: {
				organizationId: "2",
				slug: "beta",
				name: "Beta",
				descopeTenantId: "T-beta",
				provisionComplete: true,
			},
			surfaces: [
				{
					surface: "os",
					provisioned: false,
					canonicalUrl: "https://beta.os.tedix.dev/",
					handoffUrl: null,
				},
			],
		},
		{
			org: {
				organizationId: "3",
				slug: "ghost",
				name: "Ghost",
				descopeTenantId: null,
				provisionComplete: false,
			},
			surfaces: [
				{
					surface: "os",
					provisioned: true,
					canonicalUrl: "https://ghost.os.tedix.dev/",
					handoffUrl: null,
				},
			],
		},
	];
	const origins = collectAuthorizedReturnOrigins(workspaces);

	function authorize(value: string): boolean {
		const target = getLauncherReturnTarget(
			`?returnTo=${encodeURIComponent(value)}`,
		);
		return target ? isReturnTargetAuthorized(target, origins) : false;
	}

	it("authorizes a provisioned member surface", () => {
		expect(authorize("https://acme.os.tedix.dev/workspace/123#editor")).toBe(
			true,
		);
	});

	it.each([
		["look-alike host", "https://acme.os.tedix.dev.evil.example/"],
		[
			"MCP endpoint (copy-only, not a route-out)",
			"https://acme.mcp.tedix.dev/mcp",
		],
		[
			"non-provisioned surface of a provisioned org",
			"https://beta.os.tedix.dev/",
		],
		["stale host of an unprovisioned org", "https://ghost.os.tedix.dev/"],
	])("rejects %s", (_label, value) => {
		expect(authorize(value)).toBe(false);
	});
});
