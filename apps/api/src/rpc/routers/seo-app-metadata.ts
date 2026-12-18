import type { AppMetadata } from "@tedix/db/schema/apps";
import { createError, ErrorCodes } from "../orpc";

export function getAppMetadata(app: { metadata: unknown }): AppMetadata {
	const raw = app.metadata;
	if (!raw || typeof raw !== "object") return {} as AppMetadata;
	return raw as AppMetadata;
}

export function resolveSiteUrl(
	app: { primaryDomain: string | null },
	metadata: AppMetadata,
	override: string | undefined,
): string {
	const fromConfig = metadata.seoConfig?.gscPropertyUrl;
	const fromDomain = app.primaryDomain ? `https://${app.primaryDomain}/` : null;
	const siteUrl = override || fromConfig || fromDomain;
	if (!siteUrl) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"No GSC property URL configured. Pass siteUrl, set seoConfig.gscPropertyUrl, or set the app's primaryDomain.",
		);
	}
	return siteUrl;
}
