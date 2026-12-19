import type { DbQueryClient } from "../../query-client";
import type {
	TediMemoryDocumentRow,
	TediMemoryStorePlane,
} from "../../schema/tedi-memory";
import type { TediMemoryOwnerState } from "../tedi-memory-owner";
import type { TediMemoryQuery } from "../tedi-memory-store";

/** One side of a comparison. `read` runs the gateway's read operations for one tedi. */
export interface TediMemoryCopySide {
	page(afterId?: string): Promise<TediMemoryDocumentRow[]>;
	read(tediId: string, query: TediMemoryQuery): Promise<unknown>;
}

export interface TediMemoryOwnerPort extends TediMemoryCopySide {
	state(): Promise<TediMemoryOwnerState | null>;
	/** False, with nothing changed, when a move with a later claim holds the owner. */
	setState(state: TediMemoryOwnerState, claim: string): Promise<boolean>;
	/** Refused unless the import holding `claim` holds the owner. */
	clear(claim: string): Promise<unknown>;
	put(rows: TediMemoryDocumentRow[], claim: string): Promise<unknown>;
	/** Resolves true when the owner port refuses another organization's owner. */
	refusesOtherOrganization(): Promise<boolean>;
}

export interface TediMemoryMoveInput {
	organizationId: string;
	/** Recorded on the route, for example `operator:<id>`. */
	actor: string;
	shared: DbQueryClient;
	owner: TediMemoryOwnerPort;
}

export interface TediMemoryParityReport {
	organizationId: string;
	direction: "import" | "restore";
	source: { rows: number; digest: string };
	target: { rows: number; digest: string };
	/** Row ids, at most 50 each. */
	missing: string[];
	unexpected: string[];
	changed: string[];
	/** Rows of tedis deleted from the shared store; they cannot be restored there. */
	skippedTedis: string[];
	queries: {
		compared: number;
		mismatched: { tediId: string; operation: string; name?: string }[];
	};
	denial: { otherTedi: boolean; otherOrganization: boolean };
	ok: boolean;
	digest: string;
}

export type TediMemoryMoveResult =
	| {
			status: "switched" | "parity_failed";
			plane: TediMemoryStorePlane;
			report: TediMemoryParityReport;
	  }
	| {
			status: "unchanged" | "refused";
			plane: TediMemoryStorePlane;
			reason: string;
	  };
