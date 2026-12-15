const ACCOUNT_ID = /^[0-9a-f]{32}$/i;
const GATEWAY_ID = /^[a-z0-9][a-z0-9-_]{0,63}$/;
const DASHBOARD_ACCOUNT_URL =
	/^\s*(?:https?:\/\/)?dash\.cloudflare\.com\/([0-9a-f]{32})(?:[/?#]|\s*$)/i;

/** Pulls the account id out of a pasted dash.cloudflare.com/<id>/... address. */
export function accountIdFromPaste(text: string): string {
	return DASHBOARD_ACCOUNT_URL.exec(text)?.[1] ?? text;
}

/** Why a Cloudflare account id cannot be used, or null when it can. */
export function accountIdError(value: string): string | null {
	return ACCOUNT_ID.test(value.trim())
		? null
		: "Use the 32-character account id from the Cloudflare dashboard, or paste its dash.cloudflare.com address.";
}

/** Why an AI Gateway id cannot be used, or null when it can. */
export function gatewayIdError(value: string): string | null {
	return GATEWAY_ID.test(value.trim())
		? null
		: "Use the gateway's name: lowercase letters, digits, - and _, up to 64 characters.";
}
