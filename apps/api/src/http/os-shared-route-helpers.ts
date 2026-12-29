import type { OsDerivedAccessEnvelope } from "@tedix/api-contract/schemas/os-collaboration";
import type { HonoRequest } from "hono";

export function readShareBody(request: HonoRequest): Promise<unknown> {
	return request.json().catch(() => null);
}

export function bodyString(body: unknown, key: string): string {
	if (typeof body !== "object" || body === null) return "";
	const value = (body as Record<string, unknown>)[key];
	return typeof value === "string" ? value : "";
}

/** Bind the share handlers' recipient checks to the caller's own credential. */
export async function shareRecipient(request: Request, env: CloudflareEnv) {
	const {
		authorizeOsShareRecipient,
		identifyOsShareRecipient,
		osShareCallerFileAccess,
		osShareCallerMayManage,
	} = await import("../rpc/os-share-authorization");
	const fileAccess = (link: Parameters<typeof osShareCallerFileAccess>[2]) =>
		osShareCallerFileAccess(request, env, link);
	return {
		authorize: (
			link: { organizationId: string },
			role: "viewer" | "use" | "edit" | "build",
			accessEnvelope?: OsDerivedAccessEnvelope,
		) =>
			authorizeOsShareRecipient(request, env, {
				organizationId: link.organizationId,
				role,
				accessEnvelope,
			}),
		identify: () => identifyOsShareRecipient(request, env),
		fileAccess,
		canReadFile: async (link: Parameters<typeof fileAccess>[0]) =>
			(await fileAccess(link))?.status === "active",
		mayManage: (link: Parameters<typeof osShareCallerMayManage>[2]) =>
			osShareCallerMayManage(request, env, link),
	};
}
