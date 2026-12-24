import { WorkGmailDraftContentSchema } from "@tedix/api-contract/schemas/work-gmail-draft";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { sha256Hex } from "@tedix/worker-kit/crypto";

export function gmailDraftContentDigest(subject: string, body: string) {
	const content = WorkGmailDraftContentSchema.parse({ subject, body });
	return sha256Hex(stableStringify(content));
}
