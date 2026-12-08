import { describe, expect, it } from "vite-plus/test";
import {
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

describe("Poppy issuer signing-key rotation", () => {
	it("keeps tokens minted before rotation valid while the previous secret is listed", async () => {
		const { access_token, refresh_token } = await mint(previousSecret);

		await expect(
			verifyPersonalAgentAccessToken([currentSecret, previousSecret], issuer, {
				token: access_token,
				resource,
			}),
		).resolves.toMatchObject({ subject: "user_1" });
		await expect(
			readPersonalAgentRefreshToken(
				[currentSecret, previousSecret],
				issuer,
				refresh_token,
				clientId,
			),
		).resolves.toMatchObject({ subject: "user_1", generation: 0 });
	});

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
