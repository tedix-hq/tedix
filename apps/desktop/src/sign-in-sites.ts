/** How cookie hosts are shown to the person: one row per site. */

/** Endings where the site's name is one label further left. Not the full public list. */
const DOUBLE_ENDINGS = new Set(
	(
		"co.uk org.uk gov.uk ac.uk me.uk com.au net.au org.au co.jp ne.jp or.jp co.nz " +
		"com.br co.in co.kr com.mx com.ar com.tr com.cn com.sg com.hk com.tw co.za co.il " +
		"com.co com.pe com.ua com.pl co.at or.at " +
		"github.io pages.dev workers.dev vercel.app netlify.app herokuapp.com " +
		"appspot.com web.app firebaseapp.com azurewebsites.net cloudfront.net " +
		"amazonaws.com myshopify.com"
	).split(" "),
);

export const bareHost = (host: string) => host.replace(/^\./, "").toLowerCase();

export function siteOf(host: string) {
	const bare = bareHost(host);
	if (/^[\d.]+$/.test(bare) || bare.includes(":")) return bare;
	const labels = bare.split(".");
	const keep = DOUBLE_ENDINGS.has(labels.slice(-2).join(".")) ? 3 : 2;
	return labels.slice(-keep).join(".");
}

export type Sensitive = "bank" | "mail" | "passwords";

/**
 * Whole sites, or the name before any ending. A list of common ones: it can
 * miss a bank, which is why nothing is ever ticked for the person.
 */
const KNOWN: Record<Sensitive, string> = {
	passwords:
		"1password bitwarden lastpass dashlane keepersecurity nordpass roboform enpass",
	bank:
		"paypal wise revolut n26 stripe klarna coinbase binance kraken chase " +
		"bankofamerica wellsfargo citi capitalone americanexpress hsbc barclays " +
		"santander ing ubs nordea op.fi s-pankki danskebank commerzbank dkb comdirect " +
		"postbank schwab fidelity vanguard robinhood etrade ally.com discover monzo " +
		"lloydsbank natwest bnpparibas credit-agricole societegenerale sparkasse",
	// Google, Microsoft, Apple and Yahoo sign-ins open the mailbox too.
	mail:
		"google.com gmail outlook live.com office.com office365 microsoft.com " +
		"microsoftonline yahoo proton.me protonmail icloud apple.com fastmail " +
		"zoho hey.com aol gmx web.de mail.ru yandex tutanota tuta",
};

export function sensitive(
	site: string,
	hosts: Iterable<string> = [],
): Sensitive | undefined {
	const name = site.split(".")[0]!;
	for (const [kind, words] of Object.entries(KNOWN)) {
		const list = words.split(" ");
		if (list.includes(site) || list.includes(name)) return kind as Sensitive;
	}
	if (/bank|sparkasse|creditunion/.test(site)) return "bank";
	if (/mail/.test(site)) return "mail";
	for (const host of hosts) if (/^\.?(web)?mail\./i.test(host)) return "mail";
}
