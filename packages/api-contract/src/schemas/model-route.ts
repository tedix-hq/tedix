import * as z from "zod";
import { capabilityTargetBlockReason } from "./capability-target";

/** Mirrors `credential_ref` in the residency/Azure-secrets contract. */
export const CredentialRefSchema = z
	.string()
	.regex(
		/^[A-Za-z][A-Za-z0-9_]{0,99}$/,
		"A credential reference is an organization secret name",
	);
export type CredentialRef = z.infer<typeof CredentialRefSchema>;

/**
 * The call-time egress rule for an organization endpoint. Shared with the other
 * tenant-target capabilities in `capability-target.ts` so a new capability
 * never loosens them.
 */
export function modelRouteTargetBlockReason(rawUrl: string): string | null {
	return capabilityTargetBlockReason(rawUrl, "model routes");
}
