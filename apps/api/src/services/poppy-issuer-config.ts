export const POPPY_ISSUER_PATH = "/poppy/issuer";
export const POPPY_CODE_GRANT = "authorization_code";
export const POPPY_REFRESH_GRANT = "refresh_token";
export const POPPY_DEVICE_GRANT =
	"urn:ietf:params:oauth:grant-type:device_code";

const ORGANIZATION_ID = /^[a-z0-9][a-z0-9-]{0,127}$/;

export function poppyIssuerUrl(apiUrl: string, organizationId: string) {
	const url = URL.parse(apiUrl);
	if (url?.protocol !== "https:" || !ORGANIZATION_ID.test(organizationId))
		return null;
	return `${url.origin}${POPPY_ISSUER_PATH}/${organizationId}`;
}
