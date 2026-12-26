import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { fencedOrganizationBucket } from "./organization-storage-write";
import type {
	AgentSessionEventBody,
	AgentSessionEventBodyStore,
} from "@tedix/db/queries/agent-session-requests";

type Owner = { organizationId: string; userId: string };
interface BodyBucket {
	put(key: string, value: ArrayBuffer): Promise<unknown>;
	get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
}

function prefix(owner: Owner) {
	return `agent-session-events/v1/${encodeURIComponent(owner.organizationId)}/${encodeURIComponent(owner.userId)}/`;
}

/** Uses the private TEDI_R2_BUCKET binding, placed in EU by the installation. */
export function agentSessionEventBodies(
	bucket: BodyBucket,
): AgentSessionEventBodyStore {
	return {
		async write(owner, body) {
			const bytes = new TextEncoder().encode(JSON.stringify(body));
			const key = `${prefix(owner)}${await sha256Hex(bytes)}.json.gz`;
			await fencedOrganizationBucket(bucket, owner.organizationId).put(
				key,
				await new Response(
					new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip")),
				).arrayBuffer(),
			);
			return key;
		},
		async read(owner, key) {
			if (
				!key.startsWith(prefix(owner)) ||
				!/^[a-f0-9]{64}\.json\.gz$/.test(key.slice(prefix(owner).length))
			)
				throw new Error("Invalid session event body key");
			const object = await bucket.get(key);
			if (!object) throw new Error("Session event body missing");
			const bytes = await new Response(
				new Blob([await object.arrayBuffer()])
					.stream()
					.pipeThrough(new DecompressionStream("gzip")),
			).arrayBuffer();
			if (key !== `${prefix(owner)}${await sha256Hex(bytes)}.json.gz`)
				throw new Error("Session event body digest mismatch");
			const body = JSON.parse(
				new TextDecoder().decode(bytes),
			) as AgentSessionEventBody;
			if (
				typeof body.body !== "string" ||
				(body.activity !== null && typeof body.activity !== "string")
			)
				throw new Error("Invalid session event body");
			// The file stays as saved; its name is the checksum of its text.
			return withoutQuotedAnswers(
				body as unknown as JsonValue,
			) as unknown as AgentSessionEventBody;
		},
	};
}
