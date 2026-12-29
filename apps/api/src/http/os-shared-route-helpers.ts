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
		osShareCallerCanReadFile,
		osShareCallerMayManage,
	} = await import("../rpc/os-share-authorization");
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
		canReadFile: (link: Parameters<typeof osShareCallerCanReadFile>[2]) =>
			osShareCallerCanReadFile(request, env, link),
		mayManage: (link: Parameters<typeof osShareCallerMayManage>[2]) =>
			osShareCallerMayManage(request, env, link),
	};
}
