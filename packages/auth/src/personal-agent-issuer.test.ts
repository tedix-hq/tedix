import { describe, expect, it } from "vite-plus/test";
import {
	exchangePersonalAgentRefreshToken,
	issueInitialPersonalAgentTokens,
	type PersonalAgentIssuer,
	readPersonalAgentRefreshToken,
	verifyPersonalAgentAccessToken,
} from "./personal-agent-issuer";

const issuer: PersonalAgentIssuer = {
	issuer: "https://api.example/poppy/org_1",
	resources: ["https://company.example"],
};
const resource = "https://company.example";
const clientId = "https://agent.example/agent.json";
const previousSecret = "previous-issuer-secret-for-rotation-tests";
const currentSecret = "current-issuer-secret-for-rotation-tests";

async function mint(secret: string | string[]) {
	return issueInitialPersonalAgentTokens(secret, issuer, {
		id: crypto.randomUUID(),
		subject: "user_1",
		clientId,
		resource,
		scope: "mcp",
		claim: async () => true,
	});
}

it("keeps refresh tokens without a service list pinned to their original audience", async () => {
	const old = await mint(currentSecret);
	const other = "https://company.example/mcp";
	await expect(
		exchangePersonalAgentRefreshToken(
			currentSecret,
			{ ...issuer, resources: [resource, other] },
			{
				token: old.refresh_token,
				clientId,
				resources: [other],
				rotate: async () => true,
			},
		),
	).rejects.toMatchObject({ code: "invalid_target" });
});

describe("Poppy issuer signing-key rotation", () => {
	it("signs new tokens with the current secret and rejects old ones once the previous secret is dropped", async () => {
		const fresh = await mint([currentSecret, previousSecret]);
		const old = await mint(previousSecret);

		await expect(
			verifyPersonalAgentAccessToken([currentSecret], issuer, {
				token: fresh.access_token,
				resource,
			}),
		).resolves.toMatchObject({ subject: "user_1" });
		await expect(
			verifyPersonalAgentAccessToken([previousSecret], issuer, {
				token: fresh.access_token,
				resource,
			}),
		).rejects.toThrow();
		await expect(
			verifyPersonalAgentAccessToken([currentSecret], issuer, {
				token: old.access_token,
				resource,
			}),
		).rejects.toThrow();
		await expect(
			readPersonalAgentRefreshToken(
				[currentSecret],
				issuer,
				old.refresh_token,
				clientId,
			),
		).rejects.toThrow();
	});
});
