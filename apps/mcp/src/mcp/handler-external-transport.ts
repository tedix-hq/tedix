import {
	hasSkillConsentCredential,
	matchesTenantPolicyCredential,
} from "./tenant-policy-credential";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { ToolExecutionContext, RpcToolResult } from "./handler-types";

import { ExternalRequestInputError } from "./handler-external-request";
import { redactDelegationResponse } from "./embedded-host-delegation";
import {
	resolveExternalTransportTarget,
	type ExternalTransportCredentials,
} from "./external-transport-target";
import {
	buildExternalTransportRequest,
	prepareExternalTransportRequest,
} from "./external-transport-request";
import {
	GmailAccountRefused,
	executeGmailDraftSend,
	executeGmailRfc2822,
} from "./external-transport-gmail";
import { sendExternalTransportRequest } from "./external-transport-send";
import { withAccountAnswer } from "./account-answer";
import { mapExternalTransportResponse } from "./external-transport-response";

export async function executeExternalTransport(
	input: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	endpoint: string,
	credentials: ExternalTransportCredentials,
): Promise<RpcToolResult> {
	const isDev = ctx.env.ENVIRONMENT === "development";
	const timeout = config.timeout ?? 15000;

	const target = await resolveExternalTransportTarget(
		input,
		ctx,
		config,
		endpoint,
		credentials,
		isDev,
	);
	if ("status" in target) return target;

	const { delegation, selectedCredential } = target;

	const method = config.method ?? "POST";
	ctx.signal?.throwIfAborted();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeout);
	const signal = ctx.signal
		? AbortSignal.any([ctx.signal, controller.signal])
		: controller.signal;

	const answered = (result: RpcToolResult) =>
		withAccountAnswer(ctx.env, selectedCredential, result);

	try {
		const requestParams = prepareExternalTransportRequest(target, ctx, config);
		if ("status" in requestParams) return requestParams;
		const { credentialReceipt } = requestParams;
		const expected = ctx.expectedPolicyCredential;
		if (
			expected &&
			(!hasSkillConsentCredential(expected) ||
				delegation ||
				!credentialReceipt ||
				config.bodyEncoding !== undefined ||
				!matchesTenantPolicyCredential(
					expected,
					selectedCredential,
					expected.accountRevisionDigest,
				))
		)
			return {
				status: 403,
				data: {
					error:
						"The account differs from the one approved for this skill. Nothing was sent.",
				},
			};

		if (config.bodyEncoding === "gmail-rfc2822") {
			return await answered(
				await executeGmailRfc2822(
					target,
					ctx,
					config,
					method,
					signal,
					timer,
					credentialReceipt,
				),
			);
		}
		if (config.bodyEncoding === "gmail-draft-send") {
			return await answered(
				await executeGmailDraftSend(
					target,
					config,
					signal,
					timer,
					credentialReceipt,
				),
			);
		}

		const request = await buildExternalTransportRequest(
			target,
			requestParams,
			config,
			method,
			signal,
		);
		if (
			hasSkillConsentCredential(expected) &&
			!(await expected.revalidateSkillConsent())
		)
			return {
				status: 403,
				data: {
					error:
						"The skill or its connection approval changed. Nothing was sent.",
				},
			};
		const response = await sendExternalTransportRequest(request, ctx, isDev);
		return await answered(
			await mapExternalTransportResponse(
				response,
				request.url,
				target,
				ctx,
				config,
				isDev,
				credentialReceipt,
			),
		);
	} catch (error) {
		ctx.signal?.throwIfAborted();
		if (error instanceof GmailAccountRefused)
			return await answered({ status: 401, data: error.data });
		if (error instanceof ExternalRequestInputError) {
			return { data: { error: error.message }, status: 400 };
		}
		if (error instanceof DOMException && error.name === "AbortError") {
			return {
				data: { error: `External request timed out after ${timeout}ms` },
				status: 408,
			};
		}
		const message = error instanceof Error ? error.message : String(error);
		return {
			data: {
				error: delegation
					? redactDelegationResponse(message, delegation.token)
					: message,
			},
			status: 502,
		};
	} finally {
		clearTimeout(timer);
	}
}
