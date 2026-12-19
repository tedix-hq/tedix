import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	cmsSiteDrillPrefix,
	readDrillJson,
	type CmsSiteDrillIdentity,
} from "./cms-site-drill-identity";

export function cmsSiteDrillReceiptKey(
	drill: Pick<CmsSiteDrillIdentity, "siteId" | "captureId">,
): string {
	return `${cmsSiteDrillPrefix(drill)}receipt.json`;
}

export type CmsSiteDrillPhase =
	| "claimed"
	| "mutated"
	| "media-deleted"
	| "restore-scheduled"
	| "restored"
	| "undo-scheduled"
	| "undone"
	| "final-scheduled"
	| "verified";

export interface CmsSiteDrillReceipt {
	version: 1;
	phase: CmsSiteDrillPhase;
	siteId: string;
	captureId: string;
	mediaKey: string;
	mediaSha256: string;
	postId: string;
	postStatus: string;
	postDigest: string;
	databaseDigest: string;
	schedulerHeartbeatValue: string | null;
	schedulerHeartbeatRevision: string | null;
	undoBookmark?: string;
	redoBookmark?: string;
	finalUndoBookmark?: string;
}

export async function readSiteDrillReceipt(
	storage: R2Bucket,
	drill: CmsSiteDrillIdentity,
): Promise<CmsSiteDrillReceipt | null> {
	const object = await storage.get(cmsSiteDrillReceiptKey(drill));
	if (!object) return null;
	const invalidMessage = "CMS site restore drill receipt invalid";
	const parsed = await readDrillJson(object, invalidMessage);
	if (!isRecord(parsed)) throw new Error(invalidMessage);
	const value: Partial<CmsSiteDrillReceipt> = parsed;
	if (
		value.version !== 1 ||
		value.siteId !== drill.siteId ||
		value.captureId !== drill.captureId ||
		![
			"claimed",
			"mutated",
			"media-deleted",
			"restore-scheduled",
			"restored",
			"undo-scheduled",
			"undone",
			"final-scheduled",
			"verified",
		].includes(value.phase ?? "") ||
		!value.mediaKey ||
		!/^[0-9a-f]{64}$/.test(value.mediaSha256 ?? "") ||
		!value.postId ||
		!value.postStatus ||
		!/^[0-9a-f]{64}$/.test(value.postDigest ?? "") ||
		!/^[0-9a-f]{64}$/.test(value.databaseDigest ?? "") ||
		(value.schedulerHeartbeatValue !== null &&
			typeof value.schedulerHeartbeatValue !== "string") ||
		(value.schedulerHeartbeatRevision !== null &&
			typeof value.schedulerHeartbeatRevision !== "string") ||
		([
			"restore-scheduled",
			"restored",
			"undo-scheduled",
			"undone",
			"final-scheduled",
			"verified",
		].includes(value.phase ?? "") &&
			!value.undoBookmark) ||
		(["undo-scheduled", "undone", "final-scheduled", "verified"].includes(
			value.phase ?? "",
		) &&
			!value.redoBookmark) ||
		(["final-scheduled", "verified"].includes(value.phase ?? "") &&
			!value.finalUndoBookmark)
	)
		throw new Error(invalidMessage);
	return value as CmsSiteDrillReceipt;
}

export async function writeSiteDrillReceipt(
	storage: R2Bucket,
	drill: CmsSiteDrillIdentity,
	receipt: CmsSiteDrillReceipt,
	claim = false,
): Promise<void> {
	const result = await storage.put(
		cmsSiteDrillReceiptKey(drill),
		JSON.stringify(receipt),
		{
			httpMetadata: { contentType: "application/json" },
			...(claim ? { onlyIf: new Headers({ "If-None-Match": "*" }) } : {}),
		},
	);
	if (!result) throw new Error("CMS site restore drill receipt claim failed");
}
