import {
	type DescopeSignupStatus,
	DescopeSignupStatusRequestSchema,
} from "@tedix/api-contract/schemas/descope-webhook";
import type { Context } from "hono";
import { getDescopeManagement } from "../lib/descope-management";
import { assertFleetAuthorityAvailable } from "../lib/fleet-authority";
import { readSignupStatus } from "../services/signup-queue";
import {
	logDescopeFailure,
	readSignedDescopeBody,
} from "./descope-audit-event";

/**
 * Tells the Descope signup flow whether reviewers can see one application.
 * Read-only: a retry, a second tab or a replayed request changes nothing.
 * Any answer other than 200 means "not confirmed"; the flow offers a retry.
 */
export async function handleDescopeSignupStatus(
	c: Context<{ Bindings: CloudflareEnv }>,
): Promise<Response> {
	try {
		const rawBody = await readSignedDescopeBody(c);
		if (rawBody instanceof Response) return rawBody;

		let payload: unknown;
		try {
			payload = JSON.parse(rawBody);
		} catch {
			return c.json({ error: "Invalid JSON" }, 400);
		}
		const parsed = DescopeSignupStatusRequestSchema.safeParse(payload);
		if (!parsed.success) return c.json({ error: "Provide userId" }, 400);

		assertFleetAuthorityAvailable(c.env);
		const status: DescopeSignupStatus = await readSignupStatus(
			getDescopeManagement(c.env, true),
			parsed.data.userId,
		);
		return c.json({ status });
	} catch (error) {
		await logDescopeFailure("descope_signup.confirmation_failed", error);
		return c.json({ error: "Signup status unavailable" }, 503);
	}
}
