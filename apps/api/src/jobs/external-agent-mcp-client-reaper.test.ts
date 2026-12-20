import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { runExternalAgentMcpClientReaperTick } from "./external-agent-mcp-client-reaper";

const listReapable = vi.hoisted(() => vi.fn());
const markReaped = vi.hoisted(() => vi.fn());
const markAttempted = vi.hoisted(() => vi.fn());
const deleteClients = vi.hoisted(() => vi.fn());
const deleteClient = vi.hoisted(() => vi.fn());
const searchClients = vi.hoisted(() => vi.fn());
const loadServers = vi.hoisted(() => vi.fn());
const listHeld = vi.hoisted(() => vi.fn());

vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: () => ({}) }));
vi.mock("../rpc/routers/descope-aih-env", () => ({
	requireAihEnv: () => ({
		DESCOPE_PROJECT_ID: "p",
		DESCOPE_MANAGEMENT_KEY: "k",
	}),
}));
vi.mock("@tedix/auth/aih-client", () => ({
	deleteDescopeMcpServerClients: deleteClients,
	deleteDescopeMcpServerClient: deleteClient,
	searchDescopeMcpServerClients: searchClients,
}));
vi.mock("@tedix/auth/aih-mcp-server", () => ({
	loadAllDescopeMcpServers: loadServers,
}));
vi.mock(
	"@tedix/db/queries/external-agent-identity/mcp-credential-reaping",
	() => ({
		listHeldExternalAgentSessionClients: listHeld,
		listReapableExternalAgentMcpCredentials: listReapable,
		markExternalAgentMcpCredentialsReaped: markReaped,
		markExternalAgentMcpCredentialCleanupAttempted: markAttempted,
	}),
);

const env = {
	DESCOPE_PROJECT_ID: "p",
	DESCOPE_MANAGEMENT_KEY: "k",
	DB: {},
} as unknown as CloudflareEnv;
const sleep = vi.fn(async () => {});
const tick = () => runExternalAgentMcpClientReaperTick(env, "run-1", { sleep });
const rows = (server: string, ...ids: string[]) =>
	ids.map((clientRecordId) => ({ clientRecordId, mcpServerId: server }));
const listed = (...ids: string[]) => ids.map((id) => ({ id }));
const reapedIds = () =>
	markReaped.mock.calls.flatMap((call) => call[1].clientRecordIds).sort();

function reapCounts() {
	markReaped.mockImplementation((_db, { clientRecordIds }) =>
		Promise.resolve(clientRecordIds.length),
	);
}

afterEach(() => {
	vi.resetAllMocks();
	vi.restoreAllMocks();
});

describe("external-agent MCP client reaper", () => {
	it("lists each server once, marks missing clients done without a call and deletes the rest", async () => {
		listReapable.mockResolvedValue([
			...rows("srv-a", "a1", "a2", "a-gone"),
			...rows("srv-b", "b-gone"),
		]);
		searchClients.mockImplementation((_env, { mcpServerId }) =>
			Promise.resolve(
				mcpServerId === "srv-a" ? listed("a1", "a2", "other") : listed("x"),
			),
		);
		deleteClients.mockResolvedValue(undefined);
		reapCounts();

		const result = await tick();

		expect(searchClients).toHaveBeenCalledTimes(2);
		expect(searchClients).toHaveBeenCalledWith(
			expect.anything(),
			{ mcpServerId: "srv-a" },
			expect.objectContaining({ timeoutMs: 15_000 }),
		);
		expect(deleteClients).toHaveBeenCalledTimes(1);
		expect(deleteClients).toHaveBeenCalledWith(expect.anything(), {
			ids: ["a1", "a2"],
			mcpServerId: "srv-a",
		});
		expect(deleteClient).not.toHaveBeenCalled();
		expect(reapedIds()).toEqual(["a-gone", "a1", "a2", "b-gone"]);
		expect(markAttempted).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			candidates: 4,
			listed: 4,
			missingMarkedDone: 2,
			deleted: 2,
			batchFailures: 0,
			deferred: 0,
			// Two lists, one delete and the sweep's server list.
			managementCalls: 4,
			revoked: 4,
		});
	});

	it("deletes session clients outside the queue unless a live row or issuance lease holds them", async () => {
		const session = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
		const sessionClient = (id: string, n: number, extra: string[] = []) => ({
			id,
			tags: [
				"external-agent",
				"external-agent-org:org",
				"external-agent-principal:p",
				`external-agent-session:${session(n)}`,
				...extra,
			],
		});
		listReapable.mockResolvedValue(rows("srv", "queued"));
		loadServers.mockResolvedValue([{ id: "srv" }, { id: "srv-2" }]);
		searchClients.mockImplementation((_env, { mcpServerId }) =>
			Promise.resolve(
				mcpServerId === "srv"
					? [
							sessionClient("queued", 1),
							sessionClient("dead", 2),
							sessionClient("issuing", 3),
							sessionClient("live-row", 4),
							sessionClient("tedi", 5, ["tedi:t"]),
							{ id: "binding", tags: ["external-agent-binding"] },
							{ id: "claude-code", tags: [] },
						]
					: [sessionClient("dead-2", 6)],
			),
		);
		listHeld.mockResolvedValue(new Set(["issuing", "live-row"]));
		deleteClients.mockResolvedValue(undefined);
		reapCounts();

		const result = await tick();

		expect(listHeld).toHaveBeenCalledWith(expect.anything(), {
			clients: [
				["dead", 2],
				["issuing", 3],
				["live-row", 4],
				["dead-2", 6],
			].map(([clientRecordId, n]) => ({
				clientRecordId,
				organizationId: "org",
				principalId: "p",
				sessionId: session(n as number),
			})),
			now: expect.any(String),
		});
		expect(deleteClients.mock.calls.map((call) => call[1])).toEqual([
			{ ids: ["queued"], mcpServerId: "srv" },
			{ ids: ["dead"], mcpServerId: "srv" },
			{ ids: ["dead-2"], mcpServerId: "srv-2" },
		]);
		expect(reapedIds()).toEqual(["dead", "dead-2", "queued"]);
		expect(result).toMatchObject({
			orphanSessionClients: 4,
			orphansHeld: 2,
			orphansDeleted: 2,
			managementCalls: 6,
		});
	});
});
