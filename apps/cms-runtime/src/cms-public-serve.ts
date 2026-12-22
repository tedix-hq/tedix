import type { Env } from "./env";
import { verifyInternalCmsRequest } from "./internal-admin-http";
import { CmsRestoreFenceUnavailableError } from "./tenant-restore-permit-queries";
import {
	publishedFallback,
	publishedFallbackSlug,
	savePublishedPage,
} from "./published-fallback";

/** Pauses between failed routing and admission checks for GET and HEAD. */
export const PUBLIC_SERVE_RETRY_DELAYS_MS = [250, 750, 1500];
export const PUBLIC_SERVE_ATTEMPTS = PUBLIC_SERVE_RETRY_DELAYS_MS.length + 1;

/** Bounded error text for logs: message plus nested causes, no stack. */
export function describePublicServeError(error: unknown): string {
	const parts: string[] = [];
	let current: unknown = error;
	for (let depth = 0; current && depth < 4; depth++) {
		if (current instanceof Error) {
			parts.push(`${current.name}: ${current.message}`);
			current = current.cause;
		} else {
			parts.push(String(current));
			break;
		}
	}
	return parts.join(" <- ").slice(0, 400);
}

export function isCmsDatabaseUnavailable(error: unknown): boolean {
	let current = error;
	for (let depth = 0; current && depth < 4; depth++) {
		if (current instanceof CmsRestoreFenceUnavailableError) return true;
		if (
			/\bD1\b|D1_ERROR|SQLITE|Requests queued for too long/i.test(
				current instanceof Error ? current.message : String(current),
			)
		)
			return true;
		current = current instanceof Error ? current.cause : null;
	}
	return false;
}

export async function publishedFallbackAdminResponse(
	request: Request,
	env: Env,
): Promise<Response> {
	if (
		request.method !== "POST" ||
		!(await verifyInternalCmsRequest(request, env))
	)
		return new Response("Unauthorized", { status: 401 });
	const input = (await request.json()) as {
		slug: string;
		action: "ticket" | "block" | "unblock";
		token: string;
		generation?: string;
	};
	if (
		!/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.slug) ||
		!["ticket", "block", "unblock"].includes(input.action) ||
		!["lifecycle", "deprovision"].includes(input.token)
	)
		return new Response("Invalid fallback control", { status: 400 });
	const result = await publishedFallback(env, input.slug).publishedFallback(
		input.slug,
		input.action === "ticket"
			? { action: "ticket" }
			: {
					action: input.action,
					token: input.token,
					generation: input.generation,
				},
	);
	return Response.json({ success: true, generation: result.generation });
}

/**
 * Outage fallback for public GET pages: reads the last saved copy when the
 * database is unavailable and saves successful GET responses for later.
 */
export async function openPublishedFallback(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
): Promise<{
	read(): Promise<Response | null>;
	save(response: Response): void;
}> {
	const fallbackSlug = publishedFallbackSlug(request, env);
	const fallback = fallbackSlug ? publishedFallback(env, fallbackSlug) : null;
	const fallbackKey = JSON.stringify([
		request.url,
		request.headers.get("accept"),
		request.headers.get("accept-language"),
		request.headers.get("accept-encoding"),
	]);
	const ticket =
		fallback && fallbackSlug
			? await fallback
					.publishedFallback(fallbackSlug, { action: "ticket" })
					.catch(() => null)
			: null;
	return {
		read: async () => {
			if (!fallback || !fallbackSlug) return null;
			const saved = await fallback
				.publishedFallback(fallbackSlug, { action: "read", key: fallbackKey })
				.catch(() => null);
			if (!saved?.page) return null;
			const headers = new Headers(saved.page.headers);
			headers.set("Cache-Control", "no-store");
			headers.set("X-Tedix-Page-Cache", "OUTAGE");
			return new Response(request.method === "HEAD" ? null : saved.page.body, {
				headers,
			});
		},
		save: (response) => {
			if (
				fallback &&
				fallbackSlug &&
				ticket?.generation &&
				request.method === "GET"
			) {
				ctx.waitUntil(
					savePublishedPage(response, (page) =>
						fallback.publishedFallback(fallbackSlug, {
							action: "save",
							key: fallbackKey,
							generation: ticket.generation!,
							page,
						}),
					).catch((error) =>
						console.error(
							"[cms-runtime] published fallback save failed",
							error,
						),
					),
				);
			}
		},
	};
}
