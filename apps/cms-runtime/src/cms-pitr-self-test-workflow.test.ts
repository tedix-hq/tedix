import { describe, expect, it, vi } from "vite-plus/test";
import {
	CMS_PITR_SELF_TEST_DO_NAME,
	CMS_PITR_SELF_TEST_INSTANCE_ID,
	CMS_PITR_SELF_TEST_RECEIPT_KEY,
	type CmsPitrSelfTestReceipt,
	runCmsPitrSelfTest,
} from "./cms-pitr-self-test-workflow";
import { EmDashDB } from "./emdash-db";

function selfTestFixture({
	objectId = CMS_PITR_SELF_TEST_DO_NAME,
	initialReceipt,
	failUndoReceipt = false,
}: {
	objectId?: string;
	initialReceipt?: CmsPitrSelfTestReceipt;
	failUndoReceipt?: boolean;
} = {}) {
	let marker: "before" | "after" | undefined;
	let scheduled: "before" | "after" | undefined;
	let receipt = initialReceipt;
	const receiptsAtReset: (CmsPitrSelfTestReceipt | undefined)[] = [];
	const exec = vi.fn((sql: string) => {
		if (sql.startsWith("INSERT INTO")) marker = "before";
		if (sql.startsWith("UPDATE")) marker = "after";
		if (sql.includes("FROM sqlite_master")) {
			return {
				toArray: () => (marker ? [{ name: "_tedix_pitr_self_test" }] : []),
			};
		}
		return { toArray: () => [{ state: marker }] };
	});
	const storage = {
		sql: { exec },
		primary: undefined as Pick<EmDashDB, "preparePitrSelfTest"> | undefined,
		getCurrentBookmark: async () => "before-bookmark",
		onNextSessionRestoreBookmark: async (bookmark: string) => {
			if (bookmark === "before-bookmark") {
				scheduled = "before";
				return "undo-bookmark";
			}
			if (bookmark === "undo-bookmark") {
				scheduled = "after";
				return "redo-bookmark";
			}
			throw new Error("unexpected bookmark");
		},
	};
	const abort = vi.fn(() => {
		receiptsAtReset.push(receipt);
		marker = scheduled;
		scheduled = undefined;
		throw new Error("Durable Object reset");
	});
	const getReceipt = vi.fn(async (key: string) =>
		key === CMS_PITR_SELF_TEST_RECEIPT_KEY && receipt
			? { json: async () => receipt }
			: null,
	);
	const putReceipt = vi.fn(
		async (
			key: string,
			body: string,
			_options?: R2PutOptions,
		): Promise<object | null> => {
			expect(key).toBe(CMS_PITR_SELF_TEST_RECEIPT_KEY);
			const next = JSON.parse(body) as CmsPitrSelfTestReceipt;
			if (failUndoReceipt && next.state === "restore-scheduled") {
				throw new Error("R2 unavailable");
			}
			receipt = next;
			return {};
		},
	);
	const idFromName = vi.fn((name: string) => ({ toString: () => name }));
	const env = {
		DB_DO: {
			idFromName,
			get: (id: { toString(): string }) => {
				expect(id.toString()).toBe(CMS_PITR_SELF_TEST_DO_NAME);
				return object;
			},
		},
		RECOVERY_STORAGE: { get: getReceipt, put: putReceipt },
	};
	const object = Object.assign(Object.create(EmDashDB.prototype), {
		ctx: { id: { toString: () => objectId }, storage, abort },
		env,
	}) as EmDashDB;
	const step = {
		do: async (_name: string, fn: () => Promise<unknown>) => fn(),
	};
	return {
		object,
		storage,
		abort,
		idFromName,
		getReceipt,
		putReceipt,
		receiptsAtReset,
		run: (instanceId = CMS_PITR_SELF_TEST_INSTANCE_ID, payload: unknown = {}) =>
			runCmsPitrSelfTest(env as never, step as never, instanceId, payload),
	};
}

describe("CMS PITR self-test", () => {
	it("restores and undoes through the Workflow with recovery bookmarks saved before each reset", async () => {
		const fixture = selfTestFixture();
		await expect(fixture.run()).resolves.toMatchObject({
			status: "verified",
			evidence: "fresh",
		});
		expect(fixture.receiptsAtReset).toEqual([
			{ version: 1, state: "restore-scheduled", undoBookmark: "undo-bookmark" },
			{
				version: 1,
				state: "undo-scheduled",
				undoBookmark: "undo-bookmark",
				redoBookmark: "redo-bookmark",
			},
		]);
		await expect(fixture.object.readPitrSelfTestState()).resolves.toBe("after");
		await expect(fixture.object.readPitrSelfTestReceiptState()).resolves.toBe(
			"verified",
		);
	});

	it.each([
		[
			"a different instance ID",
			"another-instance",
			{},
			"fixed Workflow instance ID",
		],
		[
			"caller-supplied parameters",
			CMS_PITR_SELF_TEST_INSTANCE_ID,
			{ siteId: "customer", bookmark: "forged" },
			"only empty parameters",
		],
	])(
		"rejects %s before resolving a Durable Object",
		async (_case, id, payload, error) => {
			const fixture = selfTestFixture();
			await expect(fixture.run(id, payload)).rejects.toThrow(error);
			expect(fixture.idFromName).not.toHaveBeenCalled();
		},
	);

	it("rejects a customer Durable Object before accessing storage", async () => {
		const fixture = selfTestFixture({ objectId: "customer-id" });
		await expect(fixture.object.preparePitrSelfTest()).rejects.toThrow(
			"identity mismatch",
		);
		expect(fixture.getReceipt).not.toHaveBeenCalled();
		expect(fixture.putReceipt).not.toHaveBeenCalled();
		expect(fixture.storage.sql.exec).not.toHaveBeenCalled();
	});

	it("prepares on the primary without touching replica storage", async () => {
		const replica = selfTestFixture();
		const primary = selfTestFixture();
		replica.storage.primary = primary.object;
		await replica.object.preparePitrSelfTest();
		await expect(primary.object.readPitrSelfTestState()).resolves.toBe("after");
		expect(replica.storage.sql.exec).not.toHaveBeenCalled();
		expect(replica.putReceipt).not.toHaveBeenCalled();
	});

	it("blocks reset and retry when the undo bookmark cannot be persisted", async () => {
		const fixture = selfTestFixture({ failUndoReceipt: true });
		await expect(fixture.run()).rejects.toThrow("R2 unavailable");
		await expect(fixture.run()).rejects.toThrow("operator reconciliation");
		expect(fixture.abort).not.toHaveBeenCalled();
	});

	it("leaves SQLite untouched when another run wins the conditional R2 claim", async () => {
		const fixture = selfTestFixture();
		fixture.putReceipt.mockResolvedValueOnce(null);
		await expect(fixture.run()).rejects.toThrow("already claimed");
		expect(fixture.storage.sql.exec).not.toHaveBeenCalled();
		const onlyIf = fixture.putReceipt.mock.calls[0]?.[2]?.onlyIf;
		expect(onlyIf instanceof Headers && onlyIf.get("If-None-Match")).toBe("*");
	});

	it("does not proceed to undo when a reset disconnects without restoring the marker", async () => {
		const fixture = selfTestFixture();
		fixture.abort.mockImplementationOnce(() => {
			throw new Error("Durable Object reset without restore");
		});
		await expect(fixture.run()).rejects.toThrow(
			"restore did not recover marker",
		);
		await expect(fixture.object.readPitrSelfTestReceiptState()).resolves.toBe(
			"restore-scheduled",
		);
	});

	it("returns prior verification without writing a receipt or resetting the object", async () => {
		const fixture = selfTestFixture({
			initialReceipt: { version: 1, state: "verified" },
		});
		await expect(fixture.run()).resolves.toMatchObject({
			status: "verified",
			evidence: "prior",
		});
		expect(fixture.putReceipt).not.toHaveBeenCalled();
		expect(fixture.abort).not.toHaveBeenCalled();
	});
});
