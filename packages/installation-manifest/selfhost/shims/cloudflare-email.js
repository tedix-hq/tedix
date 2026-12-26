// workerd has no `cloudflare:email`. The Workers import it beside their email
// code; a self-host sends mail through the EU providers Worker, so building a
// Cloudflare message here is refused.
export class EmailMessage {
	constructor() {
		throw new Error("cloudflare:email is not available on workerd");
	}
}
