import { updateApp } from "@tedix/db/queries/app-records";
import type { AppMetadata } from "@tedix/db/schema/apps";
import { requireAppForOrg } from "../app-scope";
import { type OrgContext, withOrg } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import {
	claimSiteVerification,
	getGscAccessToken,
	type GoogleVerificationMethod,
	type GoogleVerificationSiteType,
	inferVerificationMethod,
	releaseSiteVerification,
	requestSiteVerificationToken,
	resolveVerificationSite,
} from "./google-search-console";
import { getAppMetadata, resolveSiteUrl } from "./seo-app-metadata";
import { authedOs } from "./seo-procedure-builder";
import {
	hasPropertyAccess,
	removeProperty,
} from "./seo-search-console-queries";

export const verifyGoogle = authedOs.verifyGoogle
	.use(AUTHZ.appsWrite)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				appId: string;
				siteUrl?: string;
				verificationMethod?: GoogleVerificationMethod;
				siteType?: GoogleVerificationSiteType;
			};
			context: OrgContext;
		}) => {
			const orgId = context.organizationId;
			const app = await requireAppForOrg(context.db, orgId, input.appId);
			const metadata = getAppMetadata(app);
			const resolvedSiteUrl = resolveSiteUrl(app, metadata, input.siteUrl);
			const method = inferVerificationMethod(
				resolvedSiteUrl,
				input.verificationMethod,
			);
			const site = resolveVerificationSite(
				resolvedSiteUrl,
				method,
				input.siteType,
			);
			const accessToken = await getGscAccessToken(context, orgId);

			// First, try the actual claim — POST to siteVerification/webResource
			// with the chosen verification method. This is the real ownership
			// grant. Idempotent — calling again on an already-owned property
			// returns 200.
			const claim = await claimSiteVerification(site, method, accessToken);
			if (claim.ok) {
				return {
					verified: true,
					method,
					siteType: site.type,
					siteUrl: site.gscSiteUrl,
				};
			}

			// Fall back to a sites.get probe — covers the case where ownership
			// was granted out-of-band (e.g. someone added the SA email as Owner
			// in the GSC UI, no claim POST needed).
			let verified = false;
			try {
				verified = await hasPropertyAccess(site.gscSiteUrl, accessToken);
			} catch {
				verified = false;
			}

			return {
				verified,
				method,
				siteType: site.type,
				siteUrl: site.gscSiteUrl,
			};
		},
	);

/**
 * Request a verification token from Google for the given siteUrl and persist
 * it to `app.metadata.seoConfig.googleVerifications[siteUrl]`. The caller is
 * responsible for ensuring the meta tag is rendered on the public site
 * before invoking `verifyGoogle` to claim ownership.
 */
export const registerGoogleProperty = authedOs.registerGoogleProperty
	.use(AUTHZ.appsWrite)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				appId: string;
				siteUrl?: string;
				verificationMethod?: GoogleVerificationMethod;
				siteType?: GoogleVerificationSiteType;
			};
			context: OrgContext;
		}) => {
			const orgId = context.organizationId;
			const app = await requireAppForOrg(context.db, orgId, input.appId);
			const metadata = getAppMetadata(app);
			const resolvedSiteUrl = resolveSiteUrl(app, metadata, input.siteUrl);
			const method = inferVerificationMethod(
				resolvedSiteUrl,
				input.verificationMethod,
			);
			const site = resolveVerificationSite(
				resolvedSiteUrl,
				method,
				input.siteType,
			);
			const accessToken = await getGscAccessToken(context, orgId);

			const token = await requestSiteVerificationToken(
				site,
				method,
				accessToken,
			);

			// Keep verification tokens per site property, such as tedix.dev
			// and tedix.dev/blog. The single-string field holds the apex token.
			const prevSeo = (metadata.seoConfig ?? {}) as {
				googleVerification?: string;
				googleVerifications?: Record<string, string>;
				indexNowKey?: string;
				gscPropertyUrl?: string;
			};
			const apexUrl = app.primaryDomain
				? `https://${app.primaryDomain}/`
				: null;

			const nextVerifications = {
				...prevSeo.googleVerifications,
				[site.gscSiteUrl]: token,
			};
			const nextApexToken =
				method === "META" && apexUrl && apexUrl === site.gscSiteUrl
					? token
					: (prevSeo.googleVerification ?? undefined);

			const updatedMetadata: AppMetadata = {
				...metadata,
				seoConfig: {
					...prevSeo,
					googleVerification: nextApexToken,
					googleVerifications: nextVerifications,
				},
			};
			const updated = await updateApp(context.db, input.appId, {
				metadata: updatedMetadata,
			});
			if (!updated) {
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"Failed to persist verification token to app seoConfig",
				);
			}

			return {
				success: true as const,
				siteUrl: site.gscSiteUrl,
				siteType: site.type,
				verificationMethod: method,
				token,
				metaTag:
					method === "META"
						? `<meta name="google-site-verification" content="${token}">`
						: null,
				dnsTxtRecord: method === "DNS_TXT" ? token : null,
				message:
					method === "META"
						? "Token persisted. Render this meta tag on the public site, then call verify_google_property to claim ownership."
						: "DNS TXT token issued. Publish this TXT record, then call verify_google_property with verificationMethod=DNS_TXT.",
			};
		},
	);

/**
 * Remove a property from Google Search Console and optionally relinquish its
 * site verification. Return Google's status for each attempted deletion.
 */
export const deleteGoogleProperty = authedOs.deleteGoogleProperty
	.use(AUTHZ.appsWrite)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: { appId: string; siteUrl?: string; releaseVerification?: boolean };
			context: OrgContext;
		}) => {
			const orgId = context.organizationId;
			const app = await requireAppForOrg(context.db, orgId, input.appId);
			const metadata = getAppMetadata(app);
			const siteUrl = resolveSiteUrl(app, metadata, input.siteUrl);
			const verificationSite = resolveVerificationSite(
				siteUrl,
				inferVerificationMethod(siteUrl),
			);
			const accessToken = await getGscAccessToken(context, orgId);

			const removal = await removeProperty(siteUrl, accessToken);
			const verification =
				(input.releaseVerification ?? true)
					? await releaseSiteVerification(
							siteUrl,
							verificationSite,
							accessToken,
						)
					: { verificationReleased: false, verificationStatus: null };

			// Remove the saved token so future registration requests a fresh one.
			const prevSeo = metadata.seoConfig ?? {};
			const removedToken = prevSeo.googleVerifications?.[siteUrl];
			const apexUrl = app.primaryDomain
				? `https://${app.primaryDomain}/`
				: null;
			const clearApexToken =
				prevSeo.googleVerification !== undefined &&
				(removedToken === prevSeo.googleVerification ||
					(removedToken === undefined && siteUrl === apexUrl));
			if (removedToken !== undefined || clearApexToken) {
				const googleVerifications = { ...prevSeo.googleVerifications };
				delete googleVerifications[siteUrl];
				const updated = await updateApp(context.db, input.appId, {
					metadata: {
						...metadata,
						seoConfig: {
							...prevSeo,
							googleVerification: clearApexToken
								? undefined
								: prevSeo.googleVerification,
							googleVerifications,
						},
					},
				});
				if (!updated) {
					throw createError(
						ErrorCodes.INTERNAL_SERVER_ERROR,
						"Failed to remove verification token from app seoConfig",
					);
				}
			}

			return {
				success: true as const,
				siteUrl,
				...removal,
				...verification,
			};
		},
	);
