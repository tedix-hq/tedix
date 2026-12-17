import {
	type Client,
	ProtocolError,
	SdkError,
	SdkErrorCode,
	SdkHttpError,
} from "@modelcontextprotocol/client";
import { timingSafeEqual } from "@tedix/worker-kit/crypto";
import { createMcpLogger } from "../log";
import {
	providerIdentityDigest,
	validProviderIdentityProbeProfile,
	type ProviderIdentityProbeProfile,
} from "./provider-identity-probe";
import { rememberedEra, eraKey } from "./upstream-era-cache";
import type { UpstreamToolCall } from "./upstream-mcp-client";
import {
	FIRST_PARTY_MODERN,
	isProbeOutage,
	newClient,
	upstreamTransport,
} from "./upstream-transport";

export class IdentityProbeRejected extends Error {}

/** The upstream could not answer an identity probe; nothing says the identity is wrong. */
export class UpstreamIdentityProbeUnavailable extends Error {
	constructor(options: { cause: unknown }) {
		super("Provider identity probe unavailable", options);
	}
}

const identityProbeLog = createMcpLogger("mcp.upstream.identity_probe");

/**
 * A provider answer that rejects the probe (auth refused, other 4xx, or a
 * JSON-RPC error) is a verdict. Timeouts, 408/429, 5xx and transport faults
 * are not.
 */
function isIdentityProbeRejection(error: unknown): boolean {
	if (error instanceof SdkHttpError)
		return (
			error.status >= 400 &&
			error.status < 500 &&
			error.status !== 408 &&
			error.status !== 429
		);
	return error instanceof ProtocolError;
}

function logIdentityProbeUnavailable(
	url: string,
	toolName: string,
	error: unknown,
	signal: AbortSignal,
): void {
	let serverHost: string | undefined;
	try {
		serverHost = new URL(url).hostname;
	} catch {
		serverHost = undefined;
	}
	const timedOut =
		signal.aborted ||
		(error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout);
	identityProbeLog.warn("Provider identity probe unavailable", {
		event: "identity_probe.unavailable",
		...(serverHost ? { serverHost } : {}),
		toolName,
		...(error instanceof SdkHttpError ? { status: error.status } : {}),
		errorClass: error instanceof Error ? error.constructor.name : typeof error,
		outcome: timedOut ? "timeout" : "unavailable",
	});
}

/** Service-only preparation. The caller must first resolve and authorize an
 * immutable owner-reviewed profile and server-owned mount and credentials. */
export async function prepareUpstreamIdentityProbe(input: {
	url: string;
	fetcher: typeof globalThis.fetch;
	headers: Record<string, string>;
	modernOnly: boolean;
	signal: AbortSignal;
	timeoutMs: number;
	profile: ProviderIdentityProbeProfile;
	binding: string;
	secret: string;
	assertions?: Array<{ path: string[]; value: string }>;
}): Promise<string | null> {
	// Resolves null when the provider rejects the probe or the digest cannot be
	// formed; throws UpstreamIdentityProbeUnavailable on a timeout or outage.
	if (
		!validProviderIdentityProbeProfile(input.profile) ||
		!input.binding ||
		!input.secret
	)
		return null;
	const call: UpstreamToolCall = {
		url: input.url,
		fetcher: input.fetcher,
		headers: input.headers,
		modernOnly: input.modernOnly,
		signal: input.signal,
		timeoutMs: input.timeoutMs,
		toolName: input.profile.operation,
		args: {},
	};
	const responseLimit = new AbortController();
	const options = {
		signal: AbortSignal.any([input.signal, responseLimit.signal]),
		timeout: input.timeoutMs,
	};
	const prior = input.modernOnly
		? FIRST_PARTY_MODERN
		: rememberedEra(eraKey(input.url));
	let client = newClient();
	try {
		try {
			await client.connect(upstreamTransport(call, responseLimit), {
				...options,
				...(prior ? { prior } : {}),
			});
		} catch (error) {
			if (prior || options.signal.aborted || !isProbeOutage(error)) throw error;
			await client.close().catch(() => {});
			client = newClient();
			await client.connect(upstreamTransport(call, responseLimit), {
				...options,
				prior: { kind: "legacy" },
			});
		}
		const result = await client.callTool(
			{ name: input.profile.operation, arguments: {} },
			{
				...options,
				toolDefinition: {
					name: input.profile.operation,
					inputSchema: {
						type: "object",
						properties: {},
						additionalProperties: false,
					},
				},
				allowInputRequired: false,
			},
		);
		return await providerIdentityDigest({
			profile: input.profile,
			binding: input.binding,
			secret: input.secret,
			result,
			assertions: input.assertions,
		});
	} catch (error) {
		if (isIdentityProbeRejection(error)) return null;
		logIdentityProbeUnavailable(
			input.url,
			input.profile.operation,
			error,
			input.signal,
		);
		throw new UpstreamIdentityProbeUnavailable({ cause: error });
	} finally {
		await client.close().catch(() => {});
	}
}

/** Verify the reviewed provider identity before a call. */
export async function verifyUpstreamIdentity(
	connected: Client,
	toolName: string,
	probe: NonNullable<UpstreamToolCall["identityProbe"]>,
	requestOptions: { signal: AbortSignal; timeout: number },
): Promise<void> {
	const { profile, binding, secret, expectedDigest } = probe;
	if (
		!validProviderIdentityProbeProfile(profile) ||
		profile.operation === toolName ||
		!/^[0-9a-f]{64}$/.test(expectedDigest)
	)
		throw new IdentityProbeRejected();
	let probeResult: unknown;
	try {
		probeResult = await connected.callTool(
			{ name: profile.operation, arguments: {} },
			{
				...requestOptions,
				toolDefinition: {
					name: profile.operation,
					inputSchema: {
						type: "object",
						properties: {},
						additionalProperties: false,
					},
				},
				allowInputRequired: false,
			},
		);
	} catch (error) {
		if (isIdentityProbeRejection(error)) throw new IdentityProbeRejected();
		throw new UpstreamIdentityProbeUnavailable({ cause: error });
	}
	const actual = await providerIdentityDigest({
		profile,
		binding,
		secret,
		result: probeResult,
		assertions: probe.assertions,
	});
	if (!actual || !timingSafeEqual(actual, expectedDigest))
		throw new IdentityProbeRejected();
	if (!(await probe.revalidate().catch(() => false)))
		throw new IdentityProbeRejected();
}
