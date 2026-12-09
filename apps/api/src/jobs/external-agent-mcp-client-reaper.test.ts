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

vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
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
	loadAllDescopeMcpServers: loadServers,
}));
vi.mock("@tedix/db/queries/external-agent-identity/mcp-credentials", () => ({
	listHeldExternalAgentSessionClients: listHeld,
	listReapableExternalAgentMcpCredentials: listReapable,
	markExternalAgentMcpCredentialsReaped: markReaped,
	markExternalAgentMcpCredentialCleanupAttempted: markAttempted,
}));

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
const attemptedIds = () =>
	markAttempted.mock.calls.flatMap((call) => call[1].clientRecordIds).sort();
const notFound = () =>
	new Error(
		'AIH MCP server clients batch delete failed [400 Bad Request]: {"errorCode":"E113118","errorDescription":"MCP server client not found"}',
	);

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
	it("no-ops without Descope management credentials", async () => {
		const result = await runExternalAgentMcpClientReaperTick(
			{ DESCOPE_PROJECT_ID: "p", DB: {} } as unknown as CloudflareEnv,
			"run-1",
		);
		expect(result).toEqual({});
		expect(listReapable).not.toHaveBeenCalled();
	});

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

	it("writes ledger updates fifty rows at a time", async () => {
		const ids = Array.from({ length: 120 }, (_, i) => `gone-${i}`);
		listReapable.mockResolvedValue(rows("srv", ...ids));
		searchClients.mockResolvedValue(listed("someone-else"));
		reapCounts();

		const result = await tick();

		expect(deleteClients).not.toHaveBeenCalled();
		expect(
			markReaped.mock.calls.map((call) => call[1].clientRecordIds.length),
		).toEqual([50, 50, 20]);
		expect(result).toMatchObject({ missingMarkedDone: 120, revoked: 120 });
	});

	it("falls back to single deletes when a batch races a removal and rotates what stays unresolved", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		listReapable.mockResolvedValue(rows("srv", "ok", "gone", "bad"));
		searchClients.mockResolvedValue(listed("ok", "gone", "bad"));
		deleteClients.mockRejectedValue(notFound());
		deleteClient.mockImplementation((_env, { id }) =>
			id === "ok"
				? Promise.resolve()
				: Promise.reject(
						id === "gone"
							? notFound()
							: new Error(
									"AIH MCP server client delete failed [500 Internal Server Error]",
								),
					),
		);
		reapCounts();

		const result = await tick();

		expect(reapedIds()).toEqual(["gone", "ok"]);
		expect(attemptedIds()).toEqual(["bad"]);
		expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain(
			"E113118",
		);
		expect(result).toMatchObject({
			deleted: 2,
			alreadyGone: 1,
			deleteFailures: 1,
			batchFailures: 1,
			markedAttempted: 1,
			managementCalls: 6,
		});
	});

	it("deletes as before when the list fails or comes back empty", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		listReapable.mockResolvedValue([
			...rows("srv-a", "a1"),
			...rows("srv-b", "b1"),
		]);
		searchClients.mockImplementation((_env, { mcpServerId }) =>
			mcpServerId === "srv-a"
				? Promise.reject(new Error("list timeout"))
				: Promise.resolve([]),
		);
		loadServers.mockResolvedValue([{ id: "srv-a" }, { id: "srv-b" }]);
		deleteClients.mockResolvedValue(undefined);
		reapCounts();

		const result = await tick();

		expect(deleteClients).toHaveBeenCalledTimes(2);
		expect(reapedIds()).toEqual(["a1", "b1"]);
		expect(result).toMatchObject({
			listFailures: 2,
			missingMarkedDone: 0,
			deleted: 2,
		});
	});

	it("marks every candidate of a server Descope no longer has as done, loading servers once", async () => {
		listReapable.mockResolvedValue([
			...rows("MS-dead", "d1", "d2"),
			...rows("MS-dead-too", "e1"),
			...rows("RS-live", "l1", "l-gone"),
		]);
		searchClients.mockImplementation((_env, { mcpServerId }) =>
			Promise.resolve(mcpServerId === "RS-live" ? listed("l1") : []),
		);
		loadServers.mockResolvedValue([{ id: "RS-live" }, { id: "RS-other" }]);
		deleteClients.mockResolvedValue(undefined);
		reapCounts();

		const result = await tick();

		expect(loadServers).toHaveBeenCalledTimes(1);
		expect(deleteClients).toHaveBeenCalledTimes(1);
		expect(deleteClients).toHaveBeenCalledWith(expect.anything(), {
			ids: ["l1"],
			mcpServerId: "RS-live",
		});
		expect(reapedIds()).toEqual(["d1", "d2", "e1", "l-gone", "l1"]);
		expect(result).toMatchObject({
			serverGoneMarkedDone: 3,
			missingMarkedDone: 4,
			listFailures: 0,
			deleted: 1,
			// The sweep lists RS-other; RS-live's list is reused.
			managementCalls: 6,
		});
	});

	it("keeps the guarded fallback when the server list fails", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		listReapable.mockResolvedValue(rows("MS-maybe", "m1"));
		searchClients.mockResolvedValue([]);
		loadServers.mockRejectedValue(new Error("servers [500 Server Error]"));
		deleteClients.mockResolvedValue(undefined);
		reapCounts();

		const result = await tick();

		expect(deleteClients).toHaveBeenCalledWith(expect.anything(), {
			ids: ["m1"],
			mcpServerId: "MS-maybe",
		});
		expect(result).toMatchObject({
			serverGoneMarkedDone: 0,
			listFailures: 1,
			deleted: 1,
		});
	});

	it("gives each server a share of the call budget", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const stuck = Array.from({ length: 100 }, (_, i) => `s${i}`);
		listReapable.mockResolvedValue([
			...rows("srv-stuck", ...stuck),
			...rows("srv-live", "l1"),
		]);
		searchClients.mockImplementation((_env, { mcpServerId }) =>
			Promise.resolve(
				mcpServerId === "srv-stuck" ? listed(...stuck) : listed("l1"),
			),
		);
		deleteClients.mockImplementation((_env, { mcpServerId }) =>
			mcpServerId === "srv-stuck"
				? Promise.reject(new Error("batch [500 Server Error]"))
				: Promise.resolve(),
		);
		deleteClient.mockRejectedValue(new Error("single [500 Server Error]"));
		reapCounts();

		const result = await tick();

		// srv-stuck spends its 30 calls; srv-live still gets its list and delete.
		expect(deleteClients).toHaveBeenCalledWith(expect.anything(), {
			ids: ["l1"],
			mcpServerId: "srv-live",
		});
		expect(reapedIds()).toEqual(["l1"]);
		expect(result).toMatchObject({
			deleteFailures: 28,
			deferred: 72,
			managementCalls: 33,
		});
	});

	it("marks rows deferred by the call budget so the queue rotates", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const ids = Array.from({ length: 100 }, (_, i) => `c${i}`);
		listReapable.mockResolvedValue(rows("srv", ...ids));
		searchClients.mockResolvedValue(listed(...ids));
		deleteClients.mockRejectedValue(new Error("batch [500 Server Error]"));
		deleteClient.mockRejectedValue(new Error("single [500 Server Error]"));
		reapCounts();

		const result = await tick();

		// 1 list + 1 batch + 58 singles reach the 60-call budget.
		expect(deleteClient).toHaveBeenCalledTimes(58);
		expect(attemptedIds()).toHaveLength(100);
		expect(result).toMatchObject({
			deleteFailures: 58,
			deferred: 42,
			markedAttempted: 100,
			managementCalls: 60,
		});
	});

	it("deletes nothing when nothing is due", async () => {
		listReapable.mockResolvedValue([]);
		const result = await tick();
		expect(searchClients).not.toHaveBeenCalled();
		expect(deleteClients).not.toHaveBeenCalled();
		expect(markReaped).not.toHaveBeenCalled();
		expect(result).toMatchObject({ candidates: 0, deleted: 0, revoked: 0 });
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

it.each(["wif", "session"])(
	"expires %s ledger entries without deleting a Descope client",
	async (prefix) => {
		const id = `${prefix}:${"a".repeat(64)}`;
		listReapable.mockResolvedValue(rows("resource", id));
		markReaped.mockResolvedValue(1);
		const result = await tick();
		expect(searchClients).not.toHaveBeenCalled();
		expect(deleteClients).not.toHaveBeenCalled();
		expect(markReaped).toHaveBeenCalledWith(expect.anything(), {
			clientRecordIds: [id],
			revokedAt: expect.any(String),
		});
		expect(result).toMatchObject({ candidates: 1, deleted: 0, revoked: 1 });
	},
);
