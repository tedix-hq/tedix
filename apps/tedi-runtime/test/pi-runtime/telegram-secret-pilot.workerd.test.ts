import { env } from "cloudflare:workers";
import { abortAllDurableObjects } from "cloudflare:test";
import {
	decryptTediSecret,
	encryptTediSecret,
} from "@tedix/db/utils/secrets-encryption";
import { generateMasterKey } from "@tedix/db/utils/secrets-key-derivation";
import { expect, it } from "vite-plus/test";
import type { PiRuntimeFixture } from "./worker";

it("keeps the imported token in the object's own storage across a restart", async () => {
	const { PI_TEST } = env as unknown as {
		PI_TEST: DurableObjectNamespace<PiRuntimeFixture>;
	};
	const id = PI_TEST.idFromName(crypto.randomUUID());
	const masterKey = generateMasterKey();
	const token = `1:${crypto.randomUUID()}`;
	const step = async (
		agent: DurableObjectStub<PiRuntimeFixture>,
		body: Record<string, unknown>,
	) => {
		const response = await agent.fetch(
			new Request("https://fixture.invalid/__admin/telegram-secret-pilot", {
				method: "POST",
				headers: {
					"X-Service-Binding": "true",
					"X-Tedi-Org-Id": "fixture-org",
					"X-Tedi-Id": "fixture-tedi",
					"X-Tedix-Admin-Token": masterKey,
					"X-Fixture-Master-Key": masterKey,
				},
				body: JSON.stringify(body),
			}),
		);
		const text = await response.text();
		expect(text).not.toContain(token);
		return { status: response.status, json: JSON.parse(text) };
	};

	const imported = await step(PI_TEST.get(id), {
		phase: "import",
		sharedCiphertext: await encryptTediSecret(masterKey, "fixture-tedi", token),
	});
	expect(imported).toMatchObject({ status: 200, json: { revision: 1 } });

	await abortAllDurableObjects();
	const restarted = PI_TEST.get(id);
	expect((await step(restarted, { phase: "verify" })).json).toMatchObject({
		revision: 1,
		denials: [
			"wrong_owner",
			"wrong_owner",
			"stale_entitlement",
			"expired_entitlement",
			"revision_conflict",
		],
		restore: { revision: 1, matches: true },
		currentKeyOnly: true,
	});
	const exported = await step(restarted, { phase: "export" });
	expect(
		await decryptTediSecret(
			masterKey,
			"fixture-tedi",
			exported.json.sharedCiphertext,
		),
	).toBe(token);
});
