import { buildTranslate, type Translate } from "@tedix/widget-i18n";
import {
	resolveWidgetCatalog,
	WIDGET_CATALOGS,
	WIDGET_SOURCE_LOCALE,
} from "@tedix/widget-i18n/catalogs";
import type { GuestShare } from "@/components/guest-app-state";
import { formatDateTime } from "@/lib/time";

/**
 * The guest bar speaks the organization's visitor language, else the guest's
 * browser language. Wording comes from the shared copy catalog, and the
 * organization's own overrides win (exact locale, then its base language).
 */
export function guestCopy(organization?: GuestShare["organization"]): {
	locale: string;
	t: Translate;
} {
	const locale =
		organization?.locale || navigator.language || WIDGET_SOURCE_LOCALE;
	const base = locale.split("-")[0] ?? locale;
	const copy = organization?.copy ?? {};
	return {
		locale,
		t: buildTranslate(
			{
				...resolveWidgetCatalog(locale).catalog,
				...copy[base],
				...copy[locale],
			},
			WIDGET_CATALOGS[WIDGET_SOURCE_LOCALE],
		),
	};
}

/** Who the guest got the link from: a person, else the organization. */
export function guestAttribution(share: GuestShare, t: Translate): string {
	const { access, sharedByName } = share.share;
	if (!sharedByName && access === "anyone_with_link")
		return t("share_shared_from", {
			name: share.organization?.name ?? "Tedix",
		});
	return t("share_shared_by", { name: sharedByName ?? t("share_someone") });
}

/** The person and their organization in one line, e.g. "Shared by Ana · Acme". */
export function guestSource(share: GuestShare, t: Translate): string {
	const attribution = guestAttribution(share, t);
	const organization = share.organization?.name;
	return share.share.sharedByName && organization
		? `${attribution} · ${organization}`
		: attribution;
}

/** The link's date in the guest's language, e.g. "27. Okt. 2026". */
export function sharedOn(iso: string, locale: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	try {
		return formatDateTime(date, { dateStyle: "medium" }, locale);
	} catch {
		return formatDateTime(date, { dateStyle: "medium" }, WIDGET_SOURCE_LOCALE);
	}
}
