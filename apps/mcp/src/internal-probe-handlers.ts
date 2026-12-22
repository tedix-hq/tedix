import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { SERVICE_CALLS_ONLY } from "./internal-route-errors";

const IDENTITY_PROOF_UNAVAILABLE = {
	error: "identity_proof_unavailable",
	message: "Identity proof unavailable",
};

export async function handleMachineProbe(
	request: Request,
	env: CloudflareEnv,
): Promise<Response> {
	if (!isServiceBinding(request.headers))
		return Response.json(SERVICE_CALLS_ONLY, { status: 403 });
	try {
		const body = (await request.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (
			typeof body?.organizationId !== "string" ||
			!body.organizationId ||
			typeof body.receiptId !== "string" ||
			!body.receiptId ||
			!body.exampleArgs ||
			typeof body.exampleArgs !== "object" ||
			Array.isArray(body.exampleArgs)
		)
			return Response.json({ error: "Invalid probe request" }, { status: 400 });
		const { redeemAndPrepareMachineProviderProof } =
			await import("./mcp/tenant-machine-probe");
		const result = await redeemAndPrepareMachineProviderProof({
			organizationId: body.organizationId,
			receiptId: body.receiptId,
			exampleArgs: body.exampleArgs as Record<string, unknown>,
			env,
		});
		return Response.json(result);
	} catch {
		return Response.json(IDENTITY_PROOF_UNAVAILABLE, { status: 503 });
	}
}

export async function handleProfileProbe(
	request: Request,
	env: CloudflareEnv,
	ctx: ExecutionContext,
): Promise<Response> {
	if (!isServiceBinding(request.headers))
		return Response.json(SERVICE_CALLS_ONLY, { status: 403 });
	try {
		const body = (await request.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (
			typeof body?.organizationId !== "string" ||
			!body.organizationId ||
			typeof body.receiptId !== "string" ||
			!body.receiptId ||
			!body.exampleArgs ||
			typeof body.exampleArgs !== "object" ||
			Array.isArray(body.exampleArgs)
		)
			return Response.json({ error: "Invalid probe request" }, { status: 400 });
		const { probeReviewedProviderIdentity } =
			await import("./mcp/tenant-profile-probe");
		let credentialSummary:
			| { scope: "user" | "tenant"; connectionInstanceId?: string }
			| undefined;
		const digest = await probeReviewedProviderIdentity({
			onCredentialSummary: (summary) => {
				credentialSummary = summary;
			},
			organizationId: body.organizationId,
			receiptId: body.receiptId,
			exampleArgs: body.exampleArgs as Record<string, unknown>,
			env,
			ctx,
		});
		return digest
			? Response.json({
					accountRevisionDigest: digest,
					...(credentialSummary ? { credentialSummary } : {}),
				})
			: Response.json(IDENTITY_PROOF_UNAVAILABLE, { status: 403 });
	} catch {
		return Response.json(IDENTITY_PROOF_UNAVAILABLE, { status: 503 });
	}
}

// An owner-facing API asks the internal gateway to resolve a fresh mount.
// The descriptor is evidence for a policy revision, never an approval itself.
export async function handlePolicyMountPreparation(
	request: Request,
	url: URL,
	env: CloudflareEnv,
	ctx: ExecutionContext,
): Promise<Response> {
	if (!isServiceBinding(request.headers))
		return Response.json(SERVICE_CALLS_ONLY, { status: 403 });
	try {
		const body = (await request.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (
			typeof body?.organizationId !== "string" ||
			!body.organizationId ||
			typeof body.rootAppId !== "string" ||
			!body.rootAppId ||
			typeof body.mountedToolId !== "string" ||
			!body.mountedToolId
		)
			return Response.json(
				{ error: "Invalid mount selection" },
				{ status: 400 },
			);
		const {
			prepareTenantPolicyMount,
			prepareTenantIdentityProfileMount,
			prepareTenantNativePolicyMount,
		} = await import("./mcp/tenant-policy-mount");
		const prepare = url.pathname.endsWith("/prepare-native")
			? prepareTenantNativePolicyMount
			: url.pathname.endsWith("/prepare-profile")
				? prepareTenantIdentityProfileMount
				: prepareTenantPolicyMount;
		const result = await prepare({
			organizationId: body.organizationId,
			rootAppId: body.rootAppId,
			mountedToolId: body.mountedToolId,
			env,
			ctx,
		});
		return result
			? Response.json(result)
			: Response.json({ error: "Mount cannot be verified" }, { status: 404 });
	} catch {
		return Response.json(
			{ error: "Mount verification unavailable" },
			{ status: 503 },
		);
	}
}
