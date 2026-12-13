import { describe, expect, it } from "vite-plus/test";

import {
	createLocalDemoUserPayload,
	LOCAL_CONFIRMATION_HEADER,
	LOCAL_DEMO_PROJECT_ID,
} from "@tedix/auth/local-demo";
import type { BaseContext } from "./orpc";
import { userContext } from "./test-context";
import appsUpdateSource from "./routers/apps-update.ts?raw";
import organizationsSource from "./routers/organizations.ts?raw";
import organizationsLifecycleSource from "./routers/organizations-lifecycle.ts?raw";
import organizationsApiKeysSource from "./routers/organizations-api-keys.ts?raw";
import tedisDeleteSource from "./routers/tedis/delete.ts?raw";
import tedisAccessKeySource from "./routers/tedis/access-key.ts?raw";
import { requireStepUp } from "./step-up";

describe("requireStepUp", () => {
	it("accepts confirmation only for the local owner on a development installation", () => {
		const env = {
			ENVIRONMENT: "development",
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
		} as CloudflareEnv;
		const local = userContext({ env, claims: createLocalDemoUserPayload() });
		const action = "Rotating an API key";
		expect(() => requireStepUp(local, action)).toThrow();
		local.headers.set(LOCAL_CONFIRMATION_HEADER, "true");
		expect(() => requireStepUp(local, action)).not.toThrow();
		expect(() =>
			requireStepUp(userContext({ env, headers: local.headers }), action),
		).toThrow();
		for (const override of [
			{ ENVIRONMENT: "production" },
			{ DESCOPE_PROJECT_ID: "cloud-project" },
		]) {
			expect(() =>
				requireStepUp(
					{ ...local, env: { ...env, ...override } as CloudflareEnv },
					action,
				),
			).toThrow(/requires re-authentication/);
		}
	});

	it("rejects an interactive caller without the claim", () => {
		expect(() => requireStepUp(userContext(), "Deleting an app")).toThrowError(
			/Deleting an app requires re-authentication/,
		);
	});

	it("admits an interactive caller carrying su: true", () => {
		expect(() =>
			requireStepUp(userContext({ claims: { su: true } }), "Deleting an app"),
		).not.toThrow();
	});

	it("does not accept a truthy non-boolean claim", () => {
		const ctx = userContext();
		(ctx.user as { su?: unknown }).su = "true";
		expect(() => requireStepUp(ctx, "Deleting a tedi")).toThrow();
	});

	it("exempts principals that cannot run a step-up flow", () => {
		// API keys, M2M tokens, service bindings and tedi access keys have no
		// interactive session to step up. Demanding the claim would break
		// automation without proving anything about human intent.
		for (const authType of [
			"apikey",
			"m2m",
			"service-binding",
			"tedi",
		] as const) {
			expect(() =>
				requireStepUp({ authType } as BaseContext, "Deleting an app"),
			).not.toThrow();
		}
	});
});

/**
 * Slice one exported procedure's source out of a router module.
 *
 * The guard below used to assert that the whole FILE contained
 * `requireStepUp(context,`, which proved nothing once a file held more than one
 * gated procedure: `organizations.rotateApiKey` would have passed on
 * `organizations.delete`'s call while carrying no gate of its own. Scoping the
 * assertion to the individual export is what makes it a real check.
 */
function procedureSource(source: string, exportName: string): string {
	const start = source.indexOf(`export const ${exportName}`);
	if (start === -1) {
		throw new Error(`export ${exportName} not found — the guard is stale`);
	}
	const next = source.indexOf("\nexport ", start + 1);
	return source.slice(start, next === -1 ? source.length : next);
}

/**
 * Wiring guard. The suite above proves the helper behaves; this proves the
 * gated procedures still call it. Without it, deleting the call from a handler
 * passes everything — the helper's own tests stay green while the gate silently
 * disappears from the mutation it exists to protect.
 */
describe("step-up wiring on gated procedures", () => {
	it("binds the checked procedures to the organizations router", () => {
		for (const binding of [
			"delete: deleteOrganizationContract",
			"rotateApiKey: rotateApiKeyContract",
			"createApiKey: createApiKeyContract",
		])
			expect(organizationsSource).toContain(binding);
	});

	const guarded: ReadonlyArray<readonly [string, string, string]> = [
		[
			"organizations.delete",
			organizationsLifecycleSource,
			"deleteOrganizationContract",
		],
		[
			"organizations.rotateApiKey",
			organizationsApiKeysSource,
			"rotateApiKeyContract",
		],
		["tedis.rotateAccessKey", tedisAccessKeySource, "rotateAccessKeyProcedure"],
	];

	for (const [procedure, source, exportName] of guarded) {
		it(`${procedure} still calls requireStepUp`, () => {
			expect(procedureSource(source, exportName)).toContain(
				"requireStepUp(context,",
			);
		});
	}

	it("does not require a fresh challenge to create a scoped organization key", () => {
		expect(
			procedureSource(organizationsApiKeysSource, "createApiKeyContract"),
		).not.toContain("requireStepUp(context,");
	});

	it.each([
		["apps.delete", appsUpdateSource, "deleteAppProcedure"],
		["tedis.delete", tedisDeleteSource, "deleteTediProcedure"],
	] as const)(
		"uses ordinary authorization for %s",
		(_name, source, exportName) => {
			const procedure = procedureSource(source, exportName);
			expect(procedure).toContain("withAuthorization(");
			expect(procedure).not.toContain("requireStepUp(context,");
		},
	);
});
