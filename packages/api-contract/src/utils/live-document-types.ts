import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";

export type LiveNode = OsRichTextNode;

export interface LiveBlock {
	id: string;
	version: number;
	node: LiveNode;
}

/** An edit the room kept aside instead of applying. */
export interface LiveRecovery {
	id: string;
	blockId: string;
	/** The edit that did not land; `null` when it was a deletion. */
	node: LiveNode | null;
	/** The block it followed when it was written, to restore it near there. */
	after: string | null;
	author: string;
	at: number;
}

export type LiveOp =
	| {
			opId: string;
			kind: "put";
			blockId: string;
			/** The block before it; only used when the block is new. */
			after: string | null;
			/** The block version the edit was made on; `null` for a new block. */
			base: number | null;
			/** The block as it was at `base`, so a stale edit can still merge. */
			from?: LiveNode;
			node: LiveNode;
			/** Restoring a recovery: the recovery is cleared as this lands. */
			resolves?: string;
	  }
	| { opId: string; kind: "delete"; blockId: string; base: number }
	/** Keep an edit aside for recovery without changing the document. */
	| {
			opId: string;
			kind: "retain";
			blockId: string;
			after: string | null;
			node: LiveNode | null;
	  }
	| { opId: string; kind: "dismiss"; recoveryId: string };

export type LiveOpStatus = "applied" | "merged" | "conflict" | "duplicate";

export interface LiveOpResult {
	opId: string;
	status: LiveOpStatus;
	blockId: string | null;
	/** The block as the room now has it: `null` when it is not in the document. */
	block: LiveBlock | null;
	/** The block before it in the document. */
	after: string | null;
}

/** One block as the room changed it, as every subscribed tab is told. */
export interface LiveChange {
	opId: string | null;
	blockId: string;
	/** `null` when the block was removed. */
	block: LiveBlock | null;
	after: string | null;
}

export interface LiveDocumentState {
	/** Bumped for every accepted change; a block's version is the seq it changed at. */
	seq: number;
	/** The newest saved revision the room's content is known to include. */
	revision: number;
	revisionId: string | null;
	/** The highest seq a tab reported as saved. */
	savedSeq: number;
	blocks: LiveBlock[];
	recoveries: LiveRecovery[];
	/** Recently applied op ids, oldest first, so a resent op is not applied twice. */
	applied: string[];
}

/** The part of the room's copy a tab is sent when it subscribes. */
export interface LiveDocumentView {
	seq: number;
	revision: number;
	revisionId: string | null;
	savedSeq: number;
	blocks: LiveBlock[];
	recoveries: LiveRecovery[];
}
