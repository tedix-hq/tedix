import * as z from "zod";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { paymentPolicyId } from "./mcp-payments-records";

const verificationBudgetConfig = z.strictObject({
	organizationId: z.uuid(),
	principalId: z.uuid(),
});

export function verificationBudgetTarget(context: BaseContext) {
	const raw = (context.env as { TEDIX_PAYMENT_VERIFICATION_FIXTURE?: string })
		.TEDIX_PAYMENT_VERIFICATION_FIXTURE;
	if (
		!raw ||
		context.authType !== "service-binding" ||
		!context.externalAgentSessionId ||
		!context.externalAgentPrincipalId
	)
		return null;
	let config: z.infer<typeof verificationBudgetConfig>;
	try {
		config = verificationBudgetConfig.parse(JSON.parse(raw));
	} catch {
		return null;
	}
	if (
		config.organizationId !== context.organizationId ||
		config.principalId !== context.externalAgentPrincipalId
	)
		return null;

	const scope = {
		organizationId: config.organizationId,
		appSlug: "payments-verification",
		toolId: "verify-budget",
		currency: "USDC",
		network: "payments-verification",
	};
	return { ...scope, id: paymentPolicyId(scope) };
}

export function requireVerificationBudgetTarget(context: BaseContext) {
	const target = verificationBudgetTarget(context);
	if (!target)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Payments test budget access required",
		);
	return target;
}
