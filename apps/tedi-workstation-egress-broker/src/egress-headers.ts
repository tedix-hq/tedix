export const INTERNAL_HEADER_PREFIX = "x-tedix-workstation-egress-";
export const ROUTE_TYPE_HEADER = "x-tedix-workstation-egress-route-type";
export const ROUTE_ID_HEADER = "x-tedix-workstation-egress-route-id";
export const ROUTE_REF_HEADER = "x-tedix-workstation-egress-route-ref";
export const ROUTE_HOSTS_HEADER = "x-tedix-workstation-egress-route-hosts";
export const ROUTE_PORTS_HEADER = "x-tedix-workstation-egress-route-ports";
export const CREDENTIAL_PROVIDER_HEADER =
	"x-tedix-workstation-egress-credential-provider";
export const GITHUB_REPOSITORY_HEADER =
	"x-tedix-workstation-egress-github-repository";
export const GITHUB_REPOSITORY_ID_HEADER =
	"x-tedix-workstation-egress-github-repository-id";
export const GITHUB_INSTALLATION_ID_HEADER =
	"x-tedix-workstation-egress-github-installation-id";
export const ARTIFACTS_REPOSITORY_PATH_HEADER =
	"x-tedix-workstation-egress-artifacts-repository-path";
export const ORGANIZATION_ID_HEADER =
	"x-tedix-workstation-egress-organization-id";
export const TEDI_ID_HEADER = "x-tedix-workstation-egress-tedi-id";
export const LEASE_ID_HEADER = "x-tedix-workstation-egress-lease-id";
export const WORKSTATION_ID_HEADER =
	"x-tedix-workstation-egress-workstation-id";
export const WORK_ITEM_ID_HEADER = "x-tedix-workstation-egress-work-item-id";
export const ATTEMPT_ID_HEADER = "x-tedix-workstation-egress-attempt-id";

export function requiredHeader(request: Request, name: string): string | null {
	const value = request.headers.get(name)?.trim();
	return value && /^[A-Za-z0-9_:.\/-]{1,256}$/.test(value) ? value : null;
}

export function requiredPositiveIntegerHeader(
	request: Request,
	name: string,
): number | null {
	const raw = request.headers.get(name)?.trim();
	if (!raw || !/^\d+$/.test(raw)) return null;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value > 0 ? value : null;
}
