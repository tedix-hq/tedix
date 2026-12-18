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

it.each([
	"https://os.tedix.dev/",
	"https://evil.example/",
	"http://acme.os.tedix.dev/",
	"https://user:pass@acme.os.tedix.dev/",
	"https://acme.os.tedix.dev:8443/",
	"not a url",
])("rejects unsafe return target %s", (target) => {
	expect(parseAuthorizedTenantReturnTarget(target)).toBeNull();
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
	// The directory is the trust root: acme is fully provisioned (OS
	// route-out, plus an MCP copy endpoint); beta is a
	// provisioned org whose surfaces are all still un-provisioned; ghost has no
	// minted tenant at all. Only currently-provisioned member route-out origins
	// may ever receive a browser redirect.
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
					canonicalUrl: null,
					handoffUrl: null,
				},
				{
					surface: "mcp",
					provisioned: false,
					canonicalUrl: null,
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
					provisioned: false,
					canonicalUrl: null,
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
		["off-host redirect", "https://evil.example/"],
		["look-alike host", "https://acme.os.tedix.dev.evil.example/"],
		["non-https scheme", "http://acme.os.tedix.dev/"],
		["userinfo credentials", "https://user:pass@acme.os.tedix.dev/"],
		["explicit port", "https://acme.os.tedix.dev:8443/"],
		["javascript scheme", "javascript:alert(1)"],
		["data scheme", "data:text/html,<script>1</script>"],
		[
			"MCP endpoint (copy-only, not a route-out)",
			"https://acme.mcp.tedix.dev/mcp",
		],
		[
			"non-provisioned surface of a provisioned org",
			"https://beta.os.tedix.dev/",
		],
		["stale host of an unprovisioned org", "https://ghost.os.tedix.dev/"],
		["not a url", "not a url"],
	])("rejects %s", (_label, value) => {
		expect(authorize(value)).toBe(false);
	});
});
