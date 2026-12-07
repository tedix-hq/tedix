import { createFileRoute, useLocation } from "@tanstack/react-router";
import { InboundConsentPage } from "@/account/inbound-consent-page";
import { PoppyConsentPage } from "@/account/poppy-consent-page";

function ConsentPage() {
	const search = new URLSearchParams(
		useLocation({ select: (location) => location.searchStr }),
	);
	const token = search.get("poppy_request");
	const organizationId = search.get("poppy_org");
	return organizationId && (token || search.get("poppy_device") === "1") ? (
		<PoppyConsentPage organizationId={organizationId} token={token} />
	) : (
		<InboundConsentPage />
	);
}

export const Route = createFileRoute("/_auth/oauth/consent")({
	component: ConsentPage,
});
