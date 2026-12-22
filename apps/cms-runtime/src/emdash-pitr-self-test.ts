import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import {
	CMS_PITR_SELF_TEST_DO_NAME,
	CMS_PITR_SELF_TEST_RECEIPT_KEY,
	type CmsPitrSelfTestReceipt,
} from "./cms-pitr-self-test-workflow";
import { type Env } from "./env";
import type { EmDashContext } from "./emdash-site-drill-identity";
import type { EmDashDB } from "./emdash-db";

function pitrSelfTestEnv(
	object: EmDashContext,
): Pick<Env, "DB_DO" | "RECOVERY_STORAGE"> {
	return object.env;
}

function assertPitrSelfTestObject(object: EmDashContext): void {
	if (
		object.ctx.id.toString() !==
		durableObjectIdFromName(
			pitrSelfTestEnv(object).DB_DO,
			pitrSelfTestEnv(object),
			CMS_PITR_SELF_TEST_DO_NAME,
		).toString()
	)
		throw new Error("CMS PITR self-test object identity mismatch");
}

function pitrSelfTestPrimary(
	object: EmDashContext,
):
	| Pick<
			EmDashDB,
			| "preparePitrSelfTest"
			| "restartPitrSelfTest"
			| "readPitrSelfTestState"
			| "readPitrSelfTestReceiptState"
			| "schedulePitrSelfTestUndo"
			| "completePitrSelfTest"
	  >
	| undefined {
	return (object.ctx.storage as DurableObjectStorage & { primary?: EmDashDB })
		.primary;
}

async function pitrSelfTestReceipt(
	object: EmDashContext,
): Promise<CmsPitrSelfTestReceipt | null> {
	const receipt = await pitrSelfTestEnv(object).RECOVERY_STORAGE.get(
		CMS_PITR_SELF_TEST_RECEIPT_KEY,
	);
	if (!receipt) return null;
	const value = (await receipt.json()) as Record<string, unknown>;
	if (
		value.version !== 1 ||
		!["preparing", "restore-scheduled", "undo-scheduled", "verified"].includes(
			String(value.state),
		) ||
		(value.state !== "verified" &&
			value.state !== "preparing" &&
			(typeof value.undoBookmark !== "string" || !value.undoBookmark)) ||
		(value.state === "undo-scheduled" &&
			(typeof value.redoBookmark !== "string" || !value.redoBookmark))
	)
		throw new Error("CMS PITR self-test receipt invalid");
	return value as CmsPitrSelfTestReceipt;
}

function pitrSelfTestState(
	object: EmDashContext,
): "missing" | "before" | "after" {
	const table = object.ctx.storage.sql
		.exec<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_tedix_pitr_self_test'",
		)
		.toArray();
	if (!table.length) return "missing";
	const rows = object.ctx.storage.sql
		.exec<{ state: string }>(
			"SELECT state FROM _tedix_pitr_self_test WHERE id = 1",
		)
		.toArray();
	const state = rows[0]?.state;
	if (state === "before" || state === "after") return state;
	throw new Error("CMS PITR self-test marker invalid");
}

/** No caller-supplied site or bookmark; this RPC is fenced to one invalid-slug DO. */
export async function preparePitrSelfTest(
	object: EmDashContext,
): Promise<void> {
	assertPitrSelfTestObject(object);
	const primary = pitrSelfTestPrimary(object);
	if (primary) return primary.preparePitrSelfTest();
	const receipt = await pitrSelfTestReceipt(object);
	if (receipt?.state === "preparing")
		throw new Error(
			"CMS PITR self-test preparation needs operator reconciliation",
		);
	if (receipt) return;
	const claim = await pitrSelfTestEnv(object).RECOVERY_STORAGE.put(
		CMS_PITR_SELF_TEST_RECEIPT_KEY,
		JSON.stringify({ version: 1, state: "preparing" }),
		{
			httpMetadata: { contentType: "application/json" },
			onlyIf: new Headers({ "If-None-Match": "*" }),
		},
	);
	if (!claim) throw new Error("CMS PITR self-test already claimed");
	object.ctx.storage.sql.exec(
		"CREATE TABLE IF NOT EXISTS _tedix_pitr_self_test (id INTEGER PRIMARY KEY, state TEXT NOT NULL)",
	);
	object.ctx.storage.sql.exec(
		"INSERT INTO _tedix_pitr_self_test (id, state) VALUES (1, 'before') ON CONFLICT(id) DO UPDATE SET state = 'before'",
	);
	const bookmark = await object.ctx.storage.getCurrentBookmark();
	object.ctx.storage.sql.exec(
		"UPDATE _tedix_pitr_self_test SET state = 'after' WHERE id = 1",
	);
	const undoBookmark =
		await object.ctx.storage.onNextSessionRestoreBookmark(bookmark);
	// A failed receipt write leaves only the reserved object affected. Never
	// abort without the provider-issued undo point held outside its database.
	await pitrSelfTestEnv(object).RECOVERY_STORAGE.put(
		CMS_PITR_SELF_TEST_RECEIPT_KEY,
		JSON.stringify({ version: 1, state: "restore-scheduled", undoBookmark }),
		{ httpMetadata: { contentType: "application/json" } },
	);
}

/** The expected RPC disconnect is followed by a fresh-stub read in the Workflow. */
export async function restartPitrSelfTest(
	object: EmDashContext,
): Promise<void> {
	assertPitrSelfTestObject(object);
	const primary = pitrSelfTestPrimary(object);
	if (primary) return primary.restartPitrSelfTest();
	const receipt = await pitrSelfTestReceipt(object);
	if (!receipt) throw new Error("CMS PITR self-test receipt missing");
	const state = pitrSelfTestState(object);
	if (
		(receipt.state === "restore-scheduled" && state === "after") ||
		(receipt.state === "undo-scheduled" && state === "before")
	)
		object.ctx.abort();
}

export async function readPitrSelfTestState(
	object: EmDashContext,
): Promise<"missing" | "before" | "after"> {
	assertPitrSelfTestObject(object);
	const primary = pitrSelfTestPrimary(object);
	return primary ? primary.readPitrSelfTestState() : pitrSelfTestState(object);
}

export async function readPitrSelfTestReceiptState(
	object: EmDashContext,
): Promise<"missing" | CmsPitrSelfTestReceipt["state"]> {
	assertPitrSelfTestObject(object);
	const primary = pitrSelfTestPrimary(object);
	if (primary) return primary.readPitrSelfTestReceiptState();
	return (await pitrSelfTestReceipt(object))?.state ?? "missing";
}

export async function schedulePitrSelfTestUndo(
	object: EmDashContext,
): Promise<void> {
	assertPitrSelfTestObject(object);
	const primary = pitrSelfTestPrimary(object);
	if (primary) return primary.schedulePitrSelfTestUndo();
	const receipt = await pitrSelfTestReceipt(object);
	if (!receipt || receipt.state === "verified" || receipt.state === "preparing")
		throw new Error("CMS PITR self-test undo receipt unavailable");
	if (receipt.state === "undo-scheduled") return;
	if (pitrSelfTestState(object) !== "before")
		throw new Error("CMS PITR self-test restore not observed");
	const redoBookmark = await object.ctx.storage.onNextSessionRestoreBookmark(
		receipt.undoBookmark,
	);
	await pitrSelfTestEnv(object).RECOVERY_STORAGE.put(
		CMS_PITR_SELF_TEST_RECEIPT_KEY,
		JSON.stringify({ ...receipt, state: "undo-scheduled", redoBookmark }),
		{ httpMetadata: { contentType: "application/json" } },
	);
}

export async function completePitrSelfTest(
	object: EmDashContext,
): Promise<void> {
	assertPitrSelfTestObject(object);
	const primary = pitrSelfTestPrimary(object);
	if (primary) return primary.completePitrSelfTest();
	const receipt = await pitrSelfTestReceipt(object);
	if (receipt?.state === "verified") return;
	if (
		receipt?.state !== "undo-scheduled" ||
		pitrSelfTestState(object) !== "after"
	)
		throw new Error("CMS PITR self-test undo not observed");
	await pitrSelfTestEnv(object).RECOVERY_STORAGE.put(
		CMS_PITR_SELF_TEST_RECEIPT_KEY,
		JSON.stringify({ version: 1, state: "verified" }),
		{ httpMetadata: { contentType: "application/json" } },
	);
}
