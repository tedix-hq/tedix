import { cmsDb } from "./core-store";
import {
	THEME_PREVIEW_PATH,
	themeCandidateKey,
	verifyThemePreview,
	type CmsThemeCandidate,
} from "@tedix/provisioning/cms-theme-candidate";
import type { Env } from "./env";
import { lookupOrg, type OrgInfo } from "./cms-org-info";
import { resolveSlug } from "./public-proxy-hosts";
import { getCmsRestoreEpoch } from "@tedix/db/queries/cms-restore-fences/fences";
import { withSharedCmsRestorePermit } from "./tenant-restore-fence";
import { imageTransformResponse } from "./tenant-media";

const PREVIEW_ASSET_TYPES: Record<string, string> = {
	css: "text/css",
	js: "application/javascript",
	mjs: "application/javascript",
	woff2: "font/woff2",
	woff: "font/woff",
	svg: "image/svg+xml",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	avif: "image/avif",
	gif: "image/gif",
	ico: "image/x-icon",
};

function privateThemePreview(response: Response) {
	const result = new Response(
		[204, 205, 304].includes(response.status) ? null : response.body,
		response,
	);
	result.headers.set("Cache-Control", "private, no-store");
	result.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
	result.headers.set("Referrer-Policy", "no-referrer");
	result.headers.delete("Set-Cookie");
	return result;
}

/** Runs before all public routing, canonical redirects and edge caches. */
export async function serveThemePreview(
	request: Request,
	env: Env,
	render: (
		candidate: CmsThemeCandidate,
		org: OrgInfo,
		request: Request,
	) => Promise<Response>,
): Promise<Response> {
	const reject = () =>
		privateThemePreview(
			new Response("Theme preview unavailable", { status: 404 }),
		);
	if (request.method !== "GET" && request.method !== "HEAD") return reject();
	const url = new URL(request.url);
	const parts = url.pathname.slice(THEME_PREVIEW_PATH.length).split("/");
	const [id, token, ...path] = parts;
	const slug = (await resolveSlug(env, url.hostname))?.slug;
	if (!slug || !id || !token || !/^cms-[a-z0-9-]+$/.test(id)) return reject();
	const object = await env.TENANT_BUNDLES.get(themeCandidateKey(slug, id));
	if (!object) return reject();
	const candidate = await object.json<CmsThemeCandidate>();
	if (
		candidate.id !== id ||
		candidate.slug !== slug ||
		!(await verifyThemePreview(env.CMS_INTERNAL_AUTH_TOKEN, candidate, token))
	)
		return reject();
	const org = await lookupOrg(env, slug, true);
	const restoreEpoch = await getCmsRestoreEpoch(cmsDb(env), {
		siteId: candidate.siteId,
		slug,
	});
	if (
		!org ||
		org.siteId !== candidate.siteId ||
		restoreEpoch !== candidate.restoreEpoch
	)
		return reject();
	const base = `${THEME_PREVIEW_PATH}${id}/${token}`;
	const tenantUrl = new URL(request.url);
	tenantUrl.pathname = `/${path.join("/")}`;
	const publicOrigin = new URL(org.publicSiteUrl);
	tenantUrl.protocol = publicOrigin.protocol;
	tenantUrl.host = publicOrigin.host;
	// Never forward content preview, session, service auth or editing capabilities.
	tenantUrl.searchParams.delete("_preview");
	tenantUrl.searchParams.delete("_edit");
	const mediaPath = tenantUrl.pathname.startsWith("/_emdash/api/media/file/");
	if (tenantUrl.pathname.startsWith("/_emdash") && !mediaPath) return reject();
	const tenantRequest = new Request(tenantUrl, {
		// Keep Loader redirects visible; following them would leave the private preview.
		redirect: "manual",
		method: request.method,
		headers: { Accept: request.headers.get("Accept") ?? "text/html" },
	});
	try {
		return await withSharedCmsRestorePermit(env, candidate, async () => {
			let response: Response | undefined;
			const path = tenantUrl.pathname;
			const isAstroAsset = path.startsWith("/_astro/");
			let assetPath: string | undefined;
			if (isAstroAsset) assetPath = `static/${path.split("/").pop()!}`;
			else if (path.startsWith("/images/")) {
				try {
					assetPath = decodeURIComponent(path.slice(1));
				} catch {
					return reject();
				}
			}
			const extension = assetPath?.split(".").pop()?.toLowerCase() ?? "";
			const type = Object.hasOwn(PREVIEW_ASSET_TYPES, extension)
				? PREVIEW_ASSET_TYPES[extension]
				: undefined;
			if (assetPath && (isAstroAsset || type?.startsWith("image/"))) {
				const asset = await env.TENANT_BUNDLES.get(
					`${candidate.r2Prefix}${assetPath}`,
				);
				if (asset)
					response = new Response(
						request.method === "HEAD" ? null : asset.body,
						{
							headers: { "Content-Type": type ?? "application/octet-stream" },
						},
					);
				else if (isAstroAsset) return reject();
			}
			response ??=
				(await imageTransformResponse(
					env,
					org,
					env.CF_ACCOUNT_ID,
					env.CLOUDFLARE_R2_API_TOKEN,
					tenantUrl,
				)) ?? (await render(candidate, org, tenantRequest));
			const rewriteAssetLiterals = (text: string) =>
				text
					.replace(
						/(["'`]|\burl\(\s*)(\/(?:_astro\/|images\/|_image\?))/g,
						(_match, prefix: string, path: string) =>
							`${prefix}${url.origin}${base}${path}`,
					)
					// Vite's dependency table omits the slash; its preload helper adds
					// exactly one. Keep entries root-relative after that helper runs.
					// Only the generated mapDeps table is covered, not arbitrary strings
					// or computed/escaped paths elsewhere in a script.
					.replace(
						/(\b__vite__mapDeps\s*=\s*\([^;]*?\.f\s*=\s*\[)([^\]]*)(\])/g,
						(_match, prefix: string, entries: string, suffix: string) =>
							prefix +
							entries.replace(
								/(["'])_astro\/([^"'\\\r\n]+)\1/g,
								(_entry, quote: string, path: string) =>
									`${quote}${base.slice(1)}/_astro/${path}${quote}`,
							) +
							suffix,
					);
			const rewrite = (value: string) => {
				try {
					const target = new URL(value, tenantUrl);
					if (
						target.origin !== tenantUrl.origin &&
						target.origin !== url.origin
					)
						return value;
					if (value.startsWith("#")) return value;
					return `${url.origin}${base}${target.pathname}${target.search}${target.hash}`;
				} catch {
					return value;
				}
			};
			if (
				response.headers.get("Content-Type")?.startsWith("text/css") &&
				request.method !== "HEAD" &&
				response.body !== null
			) {
				const css = (await response.text()).replace(
					/url\((["']?)([^)"']+)\1\)/g,
					(_match, quote: string, value: string) =>
						`url(${quote}${rewrite(value)}${quote})`,
				);
				response = new Response(css, response);
				response.headers.delete("Content-Length");
			}
			if (
				/^(?:application|text)\/(?:javascript|ecmascript)/.test(
					response.headers.get("Content-Type") ?? "",
				) &&
				request.method !== "HEAD" &&
				response.body !== null
			) {
				response = new Response(
					rewriteAssetLiterals(await response.text()),
					response,
				);
				response.headers.delete("Content-Length");
			}
			response = privateThemePreview(response);
			response.headers.set("X-Tedix-CMS-Candidate", candidate.id);
			response.headers.set("X-Tedix-CMS-Source-Commit", candidate.sourceCommit);

			const location = response.headers.get("Location");
			if (location) response.headers.set("Location", rewrite(location));
			if (
				response.body !== null &&
				request.method !== "HEAD" &&
				response.headers.get("Content-Type")?.includes("text/html")
			) {
				const inlineText = () => {
					let pending = "";
					return {
						text(chunk: Text) {
							pending += chunk.text;
							if (chunk.lastInTextNode) {
								chunk.replace(rewriteAssetLiterals(pending), { html: true });
								pending = "";
							} else chunk.remove();
						},
					};
				};
				response = new HTMLRewriter()
					.on("script", inlineText())
					.on("style", inlineText())
					.on("[style]", {
						element(element) {
							const style = element.getAttribute("style");
							if (style)
								element.setAttribute("style", rewriteAssetLiterals(style));
						},
					})
					.on("[href], [src], [srcset], [action], astro-island", {
						element(element) {
							if (
								element.tagName === "link" &&
								/canonical|alternate/.test(element.getAttribute("rel") ?? "")
							)
								return;
							for (const attr of [
								"href",
								"src",
								"action",
								"component-url",
								"renderer-url",
								"before-hydration-url",
							]) {
								const value = element.getAttribute(attr);
								if (value) element.setAttribute(attr, rewrite(value));
							}
							const props = element.getAttribute("props");
							if (element.tagName === "astro-island" && props) {
								// HTMLRewriter returns encoded attributes. Preserve Astro's serialized
								// tuples and entities while prefixing asset strings and srcset entries.
								element.setAttribute(
									"props",
									props.replace(
										/(&quot;|"|,\s+)(\/(?:_astro\/|images\/|_image\?|_emdash\/api\/media\/file\/))/g,
										(_match, separator: string, path: string) =>
											`${separator}${url.origin}${base}${path}`,
									),
								);
							}
							const srcset = element.getAttribute("srcset");
							if (srcset)
								element.setAttribute(
									"srcset",
									srcset
										.split(",")
										.map((part) => {
											const [url, ...rest] = part.trim().split(/\s+/);
											return [rewrite(url!), ...rest].join(" ");
										})
										.join(", "),
								);
						},
					})
					.transform(response);
			}
			// Consume under the restore permit; no preview body can read across a restore.
			return new Response(
				request.method === "HEAD" ||
					response.body === null ||
					[204, 205, 304].includes(response.status)
					? null
					: await response.arrayBuffer(),
				response,
			);
		});
	} catch (error) {
		// Errors from the candidate's isolate arrive as RPC errors whose message
		// and stack are not enumerable; name them so the log shows the cause.
		console.error("cms.theme-preview.failed", {
			candidateId: id,
			errorName: error instanceof Error ? error.name : typeof error,
			errorMessage: (error instanceof Error
				? error.message
				: String(error)
			).slice(0, 1000),
			errorStack:
				error instanceof Error ? error.stack?.slice(0, 2000) : undefined,
			remote: (error as { remote?: unknown } | null)?.remote === true,
		});
		return privateThemePreview(
			new Response("Theme preview failed", { status: 503 }),
		);
	}
}
