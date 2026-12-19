import { validateUrl } from "@tedix/ssrf-guard";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { type BrokerEnv, jsonResponse } from "./broker-response";
import { CREDENTIAL_PROVIDER_HEADER } from "./egress-headers";
import {
	DENIED_METHODS,
	artifactsGitRequestMatchesRepository,
	githubRequestMatchesRepository,
	hostMatches,
	parseRouteHosts,
	parseRoutePorts,
	portOf,
	publicProxyRequest,
} from "./egress-policy";
import {
	gitTransportAuditMetadata,
	readGitV2Advertisement,
} from "./git-transport";
import {
	installationTokenForRepository,
	revokeCachedInstallationTokens,
} from "./github-app";
import {
	authorizeGitHubRequest,
	githubContext,
	mintFailureReason,
	recordGitHubAudit,
} from "./github-authority";

export async function handleProxyRoute(
	request: Request,
	env: BrokerEnv,
): Promise<Response> {
	if (DENIED_METHODS.has(request.method.toUpperCase())) {
		return jsonResponse(405, "method_not_allowed", request);
	}
	if (request.headers.get("upgrade")) {
		return jsonResponse(400, "upgrade_not_allowed", request);
	}

	const ssrfError = validateUrl(request.url);
	if (ssrfError) {
		return jsonResponse(403, "target_blocked", request, { reason: ssrfError });
	}

	const allowedHosts = parseRouteHosts(request);
	if (allowedHosts.length === 0) {
		return jsonResponse(403, "proxy_route_unconfigured", request);
	}

	const url = new URL(request.url);
	const host = url.hostname.toLowerCase();
	if (!allowedHosts.some((pattern) => hostMatches(pattern, host))) {
		return jsonResponse(403, "proxy_route_host_denied", request);
	}

	const allowedPorts = parseRoutePorts(request);
	if (allowedPorts !== null && !allowedPorts.includes(portOf(url))) {
		return jsonResponse(403, "proxy_route_host_denied", request);
	}
	if (request.headers.get(CREDENTIAL_PROVIDER_HEADER) === "artifacts_token") {
		if (!artifactsGitRequestMatchesRepository(request, url)) {
			return jsonResponse(403, "artifacts_repository_scope_mismatch", request);
		}
		try {
			return await fetch(publicProxyRequest(request));
		} catch {
			return jsonResponse(502, "artifacts_upstream_failed", request);
		}
	}

	if (request.headers.get(CREDENTIAL_PROVIDER_HEADER) !== "github_app")
		return jsonResponse(403, "github_app_required", request);
	const github = githubContext(request, url);
	if (!github)
		return jsonResponse(403, "github_authority_correlation_missing", request);

	try {
		const forwarded = publicProxyRequest(request);

		await recordGitHubAudit(
			env,
			github,
			"github.app.installation_token.issuance_requested",
			{ outcome: "requested" },
		);
		const deny = async (reason: string, status = 403): Promise<Response> => {
			await recordGitHubAudit(
				env,
				github,
				"github.app.installation_token.denied",
				{ outcome: "denied", reason },
			);
			return jsonResponse(status, reason, request);
		};
		if (!githubRequestMatchesRepository(request, url, github.repository)) {
			return await deny("github_repository_scope_mismatch");
		}
		if (env.GITHUB_APP_ENABLED !== "true") {
			try {
				await revokeCachedInstallationTokens();
			} catch {
				return await deny("github_app_token_revocation_failed", 503);
			}
			return await deny("github_app_disabled", 503);
		}
		let authorityDenial: string | null;
		try {
			authorityDenial = await authorizeGitHubRequest(env, github);
		} catch {
			authorityDenial = "authority_service_failed";
		}
		if (authorityDenial) return await deny(authorityDenial);
		let installation: Awaited<
			ReturnType<typeof installationTokenForRepository>
		>;
		try {
			installation = await installationTokenForRepository(env, {
				installationId: github.installationId,
				repository: github.repository,
				repositoryId: github.repositoryId,
			});
		} catch (error) {
			const reason = mintFailureReason(error);
			await recordGitHubAudit(
				env,
				github,
				"github.app.installation_token.issuance_outcome",
				{ outcome: "failed", reason, exception: exceptionTopology(error) },
			);
			return await deny(reason, 502);
		}
		await recordGitHubAudit(
			env,
			github,
			"github.app.installation_token.issuance_outcome",
			{
				outcome: "succeeded",
				source: installation.source,
				tokenExpiresAt: new Date(
					installation.value.expiresAt * 1000,
				).toISOString(),
			},
		);
		forwarded.headers.delete("Authorization");
		forwarded.headers.set(
			"Authorization",
			url.hostname === "github.com"
				? `Basic ${btoa(`x-access-token:${installation.value.token}`)}`
				: `Bearer ${installation.value.token}`,
		);
		let upstream: Response;
		try {
			upstream = await fetch(forwarded);
		} catch (error) {
			await recordGitHubAudit(env, github, "github.app.request.outcome", {
				outcome: "network_failure",
				reason: "github_upstream_failed",
				exception: exceptionTopology(error),
			});
			return jsonResponse(502, "github_upstream_failed", request);
		}
		const gitMetadata = gitTransportAuditMetadata(forwarded, upstream);
		const advertisement =
			upstream.ok &&
			gitMetadata.requestMethod === "GET" &&
			gitMetadata.pathClass === "info_refs" &&
			gitMetadata.gitProtocolV2
				? await readGitV2Advertisement(upstream)
				: null;
		const advertisementValid =
			!advertisement ||
			(advertisement.framing === "valid" &&
				gitMetadata.responseContentType ===
					"application/x-git-upload-pack-advertisement");
		await recordGitHubAudit(env, github, "github.app.request.outcome", {
			...gitMetadata,
			...(advertisement
				? {
						advertisementBytes: advertisement.length,
						advertisementFraming: advertisement.framing,
					}
				: {}),
			githubRequestId: upstream.headers.get("x-github-request-id"),
			outcome: !advertisementValid
				? "invalid_advertisement"
				: upstream.ok
					? "succeeded"
					: "upstream_rejected",
			upstreamStatus: upstream.status,
		});
		if (!advertisementValid)
			return jsonResponse(502, "github_git_advertisement_invalid", request);
		if (advertisement?.bytes)
			return new Response(advertisement.bytes, upstream);
		return upstream;
	} catch {
		return jsonResponse(502, "proxy_fetch_failed", request);
	}
}
