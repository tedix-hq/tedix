import { describe, expect, it, vi } from "vite-plus/test";
import { deprovisionCms } from "./cms-tenant-resources";
import { hasReviewedCmsHumanAuth } from "./cms-human-auth";

describe("CMS deprovision after a partial attempt", () => {
	it("purges published static objects before clearing bundle rows", async () => {
		const keys = new Set(["acme/1/manifest.json", "static/acme/site.css"]);
		const events: string[] = [];
		const localBindings = {
			bundlesBucket: {
				list: vi.fn(async ({ prefix }: { prefix: string }) => ({
					objects: [...keys]
						.filter((key) => key.startsWith(prefix))
						.map((key) => ({ key })),
					truncated: false,
				})),
				delete: vi.fn(async (batch: string[]) => {
					events.push(`delete:${batch.join(",")}`);
					for (const key of batch) keys.delete(key);
				}),
			},
			platformDb: {
				batch: vi.fn(async () => {
					events.push("row");
					return [{ results: [], success: true, meta: { changes: 1 } }];
				}),
				prepare: vi.fn(() => ({ bind: () => ({}) })),
			},
		} as unknown as Parameters<typeof deprovisionCms>[0];
		const result = await deprovisionCms(
			localBindings,
			"acme",
			async () => true,
		);
		expect(result.success).toBe(true);
		expect(keys.size).toBe(0);
		expect(events).toEqual([
			"delete:acme/1/manifest.json",
			"delete:static/acme/site.css",
			"row",
		]);
	});
});

const emittedHumanAuthRoot =
	'import { i as authenticate$1, t as onRequest$8 } from "./chunks/middleware_current.mjs";\nvar authenticate = authenticate$1;\nasync function callAuth(request, authMode) { await authenticate(request, authMode.config); }';
const emittedHumanAuthChunk =
	'async function authenticateHumanAssertion(request, config) {\n\tconst assertion = request.headers.get("X-Tedix-CMS-Human-Assertion");\n\tif (!assertion) return null;\n\tconst runtime = env;\n\tconst keyText = runtime.CMS_HUMAN_AUTH_KEY;\n\tconst siteId = runtime.CMS_HUMAN_AUTH_SITE_ID;\n\tconst bundleEtag = runtime.CMS_HUMAN_AUTH_BUNDLE_ETAG;\n\tif (typeof keyText !== "string" || typeof siteId !== "string" || typeof bundleEtag !== "string") rejectDescopeAuth("human_assertion_disabled", "CMS human assertion is unavailable for this bundle");\n\tconst parts = assertion.split(".");\n\tif (parts.length !== 2 || !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))) rejectDescopeAuth("human_assertion_format", "Invalid CMS human assertion");\n\tconst [payloadText, signatureText] = parts;\n\tlet payload;\n\ttry {\n\t\tconst padded = payloadText.replace(/-/g, "+").replace(/_/g, "/");\n\t\tpayload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(padded), (char) => char.charCodeAt(0))));\n\t} catch {\n\t\trejectDescopeAuth("human_assertion_json", "Invalid CMS human assertion");\n\t}\n\tconst key = await crypto.subtle.importKey("raw", new TextEncoder().encode(keyText), {\n\t\tname: "HMAC",\n\t\thash: "SHA-256"\n\t}, false, ["verify"]);\n\tconst signatureBase64 = signatureText.replace(/-/g, "+").replace(/_/g, "/");\n\tlet signature;\n\ttry {\n\t\tsignature = Uint8Array.from(atob(signatureBase64), (char) => char.charCodeAt(0));\n\t} catch {\n\t\trejectDescopeAuth("human_assertion_signature", "Invalid CMS human assertion");\n\t}\n\tif (!await crypto.subtle.verify("HMAC", key, signature.buffer, new TextEncoder().encode(payloadText))) rejectDescopeAuth("human_assertion_signature", "Invalid CMS human assertion");\n\tconst now = Math.floor(Date.now() / 1e3);\n\tconst url = new URL(request.url);\n\tif (payload.siteId !== siteId || payload.bundleEtag !== bundleEtag || payload.slug !== runtime.ORG_SLUG || payload.tenantId !== resolveRequiredTenantId(config) || payload.method !== request.method.toUpperCase() || payload.path !== url.pathname + url.search || typeof payload.iat !== "number" || typeof payload.exp !== "number" || payload.iat > now + 5 || payload.iat < now - 30 || payload.exp <= now || payload.exp > payload.iat + 30 || ![\n\t\t10,\n\t\t40,\n\t\t50\n\t].includes(payload.role) || typeof payload.subject !== "string" || !payload.subject || typeof payload.email !== "string" || !payload.email || typeof payload.name !== "string" || !payload.name) rejectDescopeAuth("human_assertion_binding", "CMS human assertion is not valid for this request");\n\treturn {\n\t\temail: payload.email,\n\t\tname: payload.name,\n\t\trole: payload.role,\n\t\tsubject: payload.subject,\n\t\tmetadata: {\n\t\t\tdescopeUserId: payload.subject,\n\t\t\tauthProvider: "tedix-cms-human"\n\t\t}\n\t};\n}\nfunction readStringArray() {}\nasync function authenticate(request, config) {\n\tconst descopeConfig = config;\n\tconst internal = authenticateInternalRequest(request, descopeConfig);\n\tif (internal) return internal;\n\tconst assertedHuman = await authenticateHumanAssertion(request, descopeConfig);\n\tif (assertedHuman) return assertedHuman;\n\tconst projectId = resolveProjectId(descopeConfig);\n\tconst baseUrl = resolveBaseUrl(descopeConfig);\n\tconst tokens = extractDescopeTokens(request);\n\tif (!tokens) rejectDescopeAuth("missing_session", "No Descope session token found (Authorization header or DS cookie)");\n\tconst jwks = getJwks(projectId, baseUrl);\n\tlet payload;\n\ttry {\n\t\tpayload = (await jwtVerify(tokens.sessionJwt, jwks, { clockTolerance: 60 })).payload;\n\t} catch (err) {\n\t\tconst msg = err instanceof Error ? err.message : String(err);\n\t\trejectDescopeAuth(`jwt_validation:${err && typeof err === "object" && "code" in err ? String(err.code) : "unknown"}`, `Descope JWT validation failed: ${msg}`);\n\t}\n\ttry {\n\t\tassertDescopeSessionBoundary(payload, {\n\t\t\tbaseUrl,\n\t\t\tprojectId\n\t\t});\n\t} catch (error) {\n\t\tconst message = error instanceof Error ? error.message : String(error);\n\t\trejectDescopeAuth(message.includes("issuer") ? "issuer_mismatch" : "audience_mismatch", message);\n\t}\n\tconst email = payload.email;\n\tif (!email) rejectDescopeAuth("missing_email", "Descope JWT missing email claim");\n\tconst role = resolveDescopeTenantRole(payload, descopeConfig);\n\treturn {\n\t\temail,\n\t\tname: await resolveDisplayName({\n\t\t\tbaseUrl,\n\t\t\temail,\n\t\t\tpayload,\n\t\t\tprojectId,\n\t\t\trefreshJwt: tokens.refreshJwt\n\t\t}),\n\t\trole,\n\t\tsubject: payload.sub,\n\t\tmetadata: {\n\t\t\ttediId: payload.tediId,\n\t\t\tdescopeUserId: payload.descopeUserId,\n\t\t\ttenants: normalizeTenantsClaim(payload.tenants),\n\t\t\tpermissions: payload.permissions\n\t\t}\n\t};\n}\n//#endregion\n//#region node_modules/@standardserver/shared/dist/index.mjs\nexport { authenticate as i };';
describe("Manifest-listed native auth chunk verification", () => {
	const module = "chunks/middleware_current.mjs";
	const graph = (chunk: string) => ({
		modules: ["virtual_astro_middleware.mjs", module],
		readModule: async (name: string) => (name === module ? chunk : null),
	});

	it("accepts long unrelated comments and quoted text in a reviewed graph", async () => {
		const padding = "theme details ".repeat(16 * 1024);
		await expect(
			hasReviewedCmsHumanAuth(
				`/* ${padding} */\n${emittedHumanAuthRoot}`,
				graph(`const theme = "${padding}";\n${emittedHumanAuthChunk}`),
			),
		).resolves.toBe(true);
	});

	it.each([
		["import {", "authenticate$1Example"],
		["export {", "authenticate as example"],
	])(
		"rejects hidden %s authority after a long comment span",
		async (start, end) => {
			const padding = "theme details ".repeat(16 * 1024);
			await expect(
				hasReviewedCmsHumanAuth(
					emittedHumanAuthRoot,
					graph(`${emittedHumanAuthChunk}\n// ${start}${padding}${end}`),
				),
			).resolves.toBe(false);
		},
	);

	it("rejects dispatch and verifier tampering", async () => {
		for (const chunk of [
			emittedHumanAuthChunk.replace(
				"if (assertedHuman) return assertedHuman;",
				"if (assertedHuman) return null;",
			),
			emittedHumanAuthChunk.replace("payload.siteId", "payload.otherId"),
		])
			expect(
				await hasReviewedCmsHumanAuth(emittedHumanAuthRoot, graph(chunk)),
			).toBe(false);
	});
});
