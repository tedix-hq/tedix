import type { AcpTurn } from "./acp-turn";

/** True only when the provider's own record proves the active turn has no open work. */
export type AcpStallProof = (turn: AcpTurn) => Promise<boolean>;

export function acpStallCheck(
	stallProof: AcpStallProof,
	activeTurn: () => AcpTurn | undefined,
): () => Promise<boolean> {
	return async () => {
		const turn = activeTurn();
		return turn ? stallProof(turn) : false;
	};
}
