import { DatabaseSync } from "node:sqlite";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import type { BaseContext } from "../../orpc";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { issueAttemptProviderCredentialProcedure } from "./attempt-provider-credential";

const mocks = vi.hoisted(() => ({
	providers: vi.fn(),
	secret: vi.fn(),
	session: vi.fn(),
}));
vi.mock("@tedix/db/queries/runner-policy", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getOrganizationProviders: mocks.providers,
}));
vi.mock("@tedix/db/queries/organization-secrets", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getOrgSecret: mocks.secret,
}));
vi.mock("@tedix/db/utils/secrets-encryption", async (original) => ({
	...(await original<Record<string, unknown>>()),
	decryptSecret: async () =>
		"FICTIONALKEYID0001:example-secret-access-key-value",
}));
vi.mock("../../../services/provider-key-session", () => ({
	awsSessionCredentials: mocks.session,
}));

const org = "11111111-1111-4111-8111-111111111111";
const work = "33333333-3333-4333-8333-333333333333";
const attempt = "44444444-4444-4444-8444-444444444444";
const databases: DatabaseSync[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
	vi.resetAllMocks();
});

const key = {
	name: "Amazon Bedrock key",
	kind: "api_key",
	enabled: true,
	billing: "Your own AWS account",
	apiKey: {
		vendor: "aws-bedrock",
		region: "us-east-1",
		accountId: "123456789012",
		secretRef: "PROVIDER_AWS_BEDROCK_KEY",
	},
	efforts: [],
	models: { "us.amazon.nova-micro-v1:0": {} },
};

function fixture(routing: Record<string, string>) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	databases.push(sqlite);
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	const expiresAt = new Date(Date.now() + 300_000).toISOString();
	sqlite.exec(`INSERT INTO organizations(id,name,slug) VALUES('${org}','Example','example');
		INSERT INTO tedis(id,organization_id,name,slug) VALUES('runner','${org}','Runner','runner'),('other','${org}','Other','other');
		INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision) VALUES('${work}','${org}','Coding task','accepted','2026-12-10T00:00:00.000Z','test');
		INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata) VALUES('${attempt}','${work}','${org}','tedi','runner','running',1,'2026-12-10T00:00:00.000Z','2026-12-10T00:00:00.000Z','${expiresAt}','${JSON.stringify({ routing })}');`);
	const db = createDbClient(createD1Facade(sqlite));
	mocks.providers.mockResolvedValue({ "key/aws-bedrock": key });
	mocks.secret.mockResolvedValue({ encryptedValue: "sealed" });
	mocks.session.mockResolvedValue({
		accessKeyId: "ASIAEXAMPLE",
		secretAccessKey: "temporary-secret",
		sessionToken: "temporary-token",
		expiresAt: "2026-12-10T04:00:00.000Z",
	});
	return (tediId: string) =>
		({
			db,
			organizationId: org,
			headers: new Headers(),
			authType: "tedi",
			tediId,
			env: { SECRETS_MASTER_KEY: "master" },
		}) as unknown as BaseContext;
}

const call = (context: BaseContext) =>
	Promise.resolve().then(() =>
		issueAttemptProviderCredentialProcedure["~orpc"].handler!({
			context,
			input: { id: work, attemptId: attempt, provider: "key/aws-bedrock" },
			path: [],
			procedure: issueAttemptProviderCredentialProcedure,
			signal: undefined,
			lastEventId: undefined,
		} as never),
	);

describe("own-key credentials for an Attempt", () => {
	it("gives the Attempt's holder temporary credentials for the key its route names", async () => {
		const as = fixture({
			modelProvider: "key/aws-bedrock",
			model: "us.amazon.nova-micro-v1:0",
		});
		await expect(call(as("runner"))).resolves.toMatchObject({
			provider: "key/aws-bedrock",
			region: "us-east-1",
			accountId: "123456789012",
			accessKeyId: "ASIAEXAMPLE",
			sessionToken: "temporary-token",
		});
		expect(mocks.session).toHaveBeenCalledWith(
			{
				accessKeyId: "FICTIONALKEYID0001",
				secretAccessKey: "example-secret-access-key-value",
			},
			"us-east-1",
		);
	});

	it("refuses another executor and an Attempt routed elsewhere before reading the key", async () => {
		const as = fixture({ modelProvider: "amazon-bedrock", model: "x" });
		await expect(call(as("other"))).rejects.toThrow();
		await expect(call(as("runner"))).rejects.toThrow(
			"This Attempt was not routed to key/aws-bedrock",
		);
		expect(mocks.secret).not.toHaveBeenCalled();
		expect(mocks.session).not.toHaveBeenCalled();
	});
});
