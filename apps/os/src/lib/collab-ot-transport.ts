import type { OtClientDelegate } from "@/collab/ot/client-delegate";
import type { CollabCanonicalStamp } from "@/collab/protocol";
import { canonicalFiles } from "./collab-doc-helpers";
import type { CollabDocCanonical } from "./collab-doc-types";
import {
	type CollabSocketTransport,
	CollabTransportError,
} from "./collab-socket-transport";

export function collabOtTransport(
	transport: CollabSocketTransport,
	canonical: () => CollabDocCanonical | null,
	path: string,
	onCanonical: (stamp: CollabCanonicalStamp) => void,
): Pick<OtClientDelegate, "fetchBase" | "submit" | "isTransientError"> {
	return {
		async fetchBase() {
			const seed = canonical();
			const frame = await transport.request({
				t: "base",
				id: 0,
				...(seed === null
					? {}
					: {
							seed: {
								revision: seed.revision,
								revisionId: seed.revisionId,
								files: canonicalFiles(seed, path),
							},
						}),
			});
			if (frame.t !== "base") throw new Error("Unexpected base reply.");
			onCanonical(frame.canonical);
			return {
				position: { generation: frame.generation, revision: frame.revision },
				content: new Map(frame.files),
			};
		},
		async submit(submission) {
			const frame = await transport.request({ t: "submit", id: 0, submission });
			if (frame.t !== "result") throw new Error("Unexpected submission reply.");
			return frame.result;
		},
		isTransientError: (error) => error instanceof CollabTransportError,
	};
}
