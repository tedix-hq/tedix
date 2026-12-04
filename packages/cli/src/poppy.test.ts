import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { parseOptions } from "./options";
import { runPoppyCommand } from "./poppy";
import {
	generatePersonalAgentSigningKey,
	SIMULATED_PERSONAL_AGENT_IDENTITIES,
} from "@tedix/auth/personal-agent-client";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

describe("tedix poppy", () => {
	it("parses poppy flags only for the poppy command", () => {
		const parsed = parseOptions([
			"poppy",
			"call",
			"--company",
			"company.example",
			"--identity",
			"simulated-amber-otter",
			"--unsigned",
		]);
		expect(parsed.command).toBe("poppy");
		expect(parsed.options.poppy).toMatchObject({
			company: "company.example",
			identity: "simulated-amber-otter",
			unsigned: true,
		});
		expect(parsed.options.positionals).toEqual(["call"]);
		expect(() => parseOptions(["work", "list", "--unsigned"])).toThrow();
	});

	it("lists the simulated identities", async () => {
		const code = await runPoppyCommand({
			json: true,
			positionals: ["identities"],
			poppy: {},
		});
		expect(code).toBe(0);
		expect(SIMULATED_PERSONAL_AGENT_IDENTITIES.length).toBeGreaterThanOrEqual(
			3,
		);
		for (const identity of SIMULATED_PERSONAL_AGENT_IDENTITIES)
			expect(identity.name).toMatch(/^Simulated /);
	});

	it("keygen writes a private JWK and prints public documents", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-poppy-"));
		dirs.push(dir);
		const keyFile = join(dir, "agent.json");
		const logs: string[] = [];
		const original = console.log;
		console.log = (value: unknown) => logs.push(String(value));
		try {
			const code = await runPoppyCommand({
				json: true,
				positionals: ["keygen"],
				poppy: {
					keyFile,
					clientId: "https://agent.example/agent.json",
				},
			});
			expect(code).toBe(0);
		} finally {
			console.log = original;
		}
		const privateJwk = JSON.parse(readFileSync(keyFile, "utf8"));
		expect(privateJwk).toMatchObject({ kty: "EC", crv: "P-256" });
		expect(privateJwk.d).toBeTruthy();
		const out = JSON.parse(logs[0]!);
		expect(out.metadata).toEqual({
			client_id: "https://agent.example/agent.json",
			jwks_uri: "https://agent.example/jwks.json",
		});
		expect(out.jwks.keys[0]).not.toHaveProperty("d");
	});

	it("binds the issuer token to the signed Session and reports a denied scope", async () => {
		const issuer = "https://issuer.example/poppy/issuer/fictional";
		const resource = "https://mcp.company.example/mcp";
		// The CLI reads claims to limit the destination. The receiving API
		// validates signatures, as covered by the issuer integration test.
		const accessToken =
			[{ alg: "HS256" }, { iss: issuer, aud: resource }]
				.map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
				.join(".") + ".fixture";
		const env = {
			TEDIX_POPPY_ACCESS_TOKEN: accessToken,
			TEDIX_POPPY_AGENT_KEY_FILE: "",
			TEDIX_POPPY_AGENT_JWK: JSON.stringify(
				await generatePersonalAgentSigningKey(),
			),
		};
		const savedEnv = Object.keys(env).map(
			(key) => [key, process.env[key]] as const,
		);
		const log = spyOn(console, "log").mockImplementation(() => {});
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (...[url, init]: Parameters<typeof globalThis.fetch>) => {
					if (url === "https://company.example/.well-known/poppy.json")
						return Response.json({
							protocol_version: "1.0",
							organization: { domain: "company.example" },
							auth: { issuer },
							tasks: { endpoint: `${resource}/poppy/tasks` },
						});
					expect(url).toBe(`${resource}/poppy/tasks`);
					const headers = new Headers(init?.headers);
					expect(headers.get("Authorization")).toBe(`Bearer ${accessToken}`);
					const claims = JSON.parse(
						Buffer.from(
							headers.get("Poppy-Session")!.split(".")[1]!,
							"base64url",
						).toString(),
					);
					expect(claims).toMatchObject({
						aud: issuer,
						ath: createHash("sha256").update(accessToken).digest("base64url"),
					});
					return Response.json(
						{ error: "insufficient_scope" },
						{ status: 403 },
					);
				},
				{ preconnect: globalThis.fetch.preconnect },
			),
		);
		try {
			Object.assign(process.env, env);
			const result = await runPoppyCommand({
				json: true,
				positionals: ["call"],
				poppy: {
					company: "company.example",
					clientId: "https://agent.example/agent.json",
					identity: "simulated-amber-otter",
					surface: "tasks",
					method: "GET",
				},
			});
			expect(result).toBe(1);
			expect(fetch).toHaveBeenCalledTimes(2);
			expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
				status: 403,
				body: '{"error":"insufficient_scope"}',
			});
		} finally {
			for (const [key, value] of savedEnv) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			fetch.mockRestore();
			log.mockRestore();
		}
	});
});
