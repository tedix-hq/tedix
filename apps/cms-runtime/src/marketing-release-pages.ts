import { renderCard, renderLink } from "./components/kumo/release-page";
import publicStyles from "./kumo-public.css?inline";
import {
	desktopRelease,
	detailLink,
	downloadLinks,
	downloads,
	nightlyVersionPattern,
	readJson,
	releasePrefix,
	versionFrom,
	versionPattern,
} from "./marketing-release-details";
import { themeInitializationScript } from "@tedix/design-tokens/theme-preference";

const docs = "/docs";
const cliReleases = "https://github.com/tedix-hq/tedix/releases";

async function releaseHistory(bucket: R2Bucket, latest: string | null) {
	const versions: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({
			prefix: releasePrefix,
			delimiter: "/",
			cursor,
		});
		for (const prefix of page.delimitedPrefixes) {
			const version = prefix.slice(releasePrefix.length, -1);
			if (versionPattern.test(version)) versions.push(version);
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	const collator = new Intl.Collator("en", { numeric: true });
	// The feed pointer advances after publication. Ignore versions staged ahead of it.
	const published = versions.filter(
		(v) => latest && collator.compare(v, latest) <= 0,
	);
	const releases = await Promise.all(
		published
			.sort((a, b) => collator.compare(b, a))
			.slice(0, 12)
			.map((version) => desktopRelease(bucket, version)),
	);
	return releases
		.flatMap((release) =>
			release && release.links.length
				? [
						renderCard(
							"article",
							`<h2>Desktop ${release.version}</h2><div class="buttons">${downloadLinks(release)}</div>${detailLink(`${downloads}/${releasePrefix}${release.version}/manifest.json`, "Files and SHA-256 checksums")}`,
						),
					]
				: [],
		)
		.join("");
}

export async function marketingReleasePage(
	request: Request,
	bucket: R2Bucket,
): Promise<Response | null> {
	const url = new URL(request.url);
	const path = url.pathname.replace(/\/$/, "");
	if (path !== "/download" && path !== "/releases") return null;
	if (request.method !== "GET" && request.method !== "HEAD") return null;
	const isHistory = path === "/releases";
	const nightly = !isHistory && url.searchParams.get("channel") === "nightly";
	const latest = versionFrom(
		await readJson(
			bucket,
			nightly ? "desktop/nightly/latest.json" : "desktop/latest.json",
		),
		nightly ? nightlyVersionPattern : versionPattern,
	);
	const cli = versionFrom(await readJson(bucket, "latest.json"));
	const desktop =
		!isHistory && latest ? await desktopRelease(bucket, latest, nightly) : null;
	const history = isHistory ? await releaseHistory(bucket, latest) : "";
	const title = isHistory
		? "Tedix releases"
		: nightly
			? "Download Tedix Nightly"
			: "Download Tedix";
	const currentCli = cli ? ` · ${cli}` : "";
	const content = isHistory
		? `<p class="intro">Browse recent desktop builds and verify their files before installing.</p>
		   <div class="history">${history || "<p>Desktop release history is unavailable right now.</p>"}</div>
		   ${renderCard("section", `<h2>CLI release history</h2><p>Read version notes and browse the published CLI assets.</p>${detailLink(cliReleases, "CLI releases on GitHub ↗")}`)}`
		: `<p class="intro">Install the Mac app to chat, manage tasks and files, and work with your team. Developers can also install the command-line tool.</p>
		   <div class="products">${renderCard(
					"section",
					`<h2>${nightly ? "Tedix Nightly for macOS" : "Desktop for macOS"}</h2>
		   <p>${desktop ? `Version ${desktop.version}. Macs made since late 2020 use Apple Silicon. ${desktop.links.length > 1 ? "On an older Mac, choose Intel." : "On an older Mac, use the regular download."}` : nightly ? "No nightly build is available yet." : "Use the installation guide to get the latest Mac build."}</p>
		   <div class="buttons">${desktop ? downloadLinks(desktop) : ""}</div>${detailLink(`${docs}/desktop-app/`, "Mac installation guide ↗")}<br>
		   ${detailLink(nightly ? "/download/" : "/download/?channel=nightly", nightly ? "Back to the regular download" : "Nightly test builds")}`,
				)}
		   ${renderCard(
					"section",
					`<h2>Command-line tool</h2><p>macOS and Linux${currentCli}</p>
		   <pre tabindex="0" aria-label="CLI installation command"><code>curl -fsSL https://downloads.tedix.dev/install.sh | sh</code></pre>
		   ${detailLink(`${docs}/cli/`, "CLI installation guide ↗")}`,
				)}</div>`;
	const html = `<!doctype html>
<html lang="en" data-tedix-public>
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><meta name="description" content="${isHistory ? "Download published Tedix Desktop and CLI releases." : "Download Tedix for Apple Silicon and Intel Macs, or install the Tedix CLI."}">
<link rel="canonical" href="https://tedix.dev${path}/${nightly ? "?channel=nightly" : ""}"><link rel="icon" href="/favicon.ico">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Comfortaa:wght@400;500;600;700&family=Raleway:wght@400;500;600;700&display=swap">
<script>${themeInitializationScript("system")}</script>
<style>${publicStyles}</style>
<style>
* {
  box-sizing: border-box;
}
body {
  margin: 0;
  background: var(--color-bg);
  color: var(--color-text);
  font: 1rem/1.55 var(--public-font-body);
}
a {
  color: var(--color-brand-600);
  text-underline-offset: .22em;
}
a:focus-visible {
  outline: 2px solid var(--color-brand-600);
  outline-offset: 4px;
}
.skip-link {
  position: absolute;
  left: 1rem;
  top: -5rem;
  z-index: 10;
  padding: .75rem;
  background: var(--color-surface);
}
.skip-link:focus {
  top: 1rem;
}
header {
  border-bottom: 1px solid var(--color-border);
}
nav,main {
  max-width: 68rem;
  margin: auto;
  padding-inline: clamp(1rem,5vw,3rem);
}
nav {
  display: flex;
  align-items: center;
  gap: 1.3rem;
  min-height: 4.5rem;
  flex-wrap: wrap;
}
nav a {
  font-size: .95rem;
}
.brand {
  margin-right: auto;
  color: var(--color-text);
  font-size: 1.35rem;
  font-family: var(--public-font-display);
  font-weight: 700;
  text-decoration: none;
}
main {
  padding-block: clamp(2.5rem,8vw,6rem);
}
h1 {
  font-family: var(--public-font-display);
  font-size: clamp(2.7rem,8vw,5.3rem);
  letter-spacing: -.04em;
  line-height: 1;
  margin: 0 0 1rem;
}
h2 {
  margin: 0;
  font-size: 1.35rem;
}
.intro,p {
  color: var(--color-text-secondary);
}
.intro {
  max-width: 39rem;
  font-size: 1.1rem;
  margin: 0 0 2.5rem;
}
.products {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 1rem;
}
.history {
  display: grid;
  gap: .85rem;
  margin-bottom: 1rem;
}
.release-card {
  padding: clamp(1rem,3vw,1.7rem);
  min-width: 0;
}
.buttons {
  display: flex;
  gap: .65rem;
  flex-wrap: wrap;
  margin: 1rem 0;
}
.detail {
  display: inline-block;
  margin-top: .45rem;
}
pre {
  padding: .8rem;
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: .55rem;
  overflow: auto;
  font-size: .83rem;
}
@media(max-width:43rem) {
  .products {
    grid-template-columns: 1fr;
  }
  nav {
    gap: .85rem;
  }
}
</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
<header><nav aria-label="Main">${renderLink("/", "Tedix", { className: "brand" })}${renderLink("/download/", "Download", { current: !isHistory })}${renderLink("/releases/", "Releases", { current: isHistory })}${renderLink("/oss/", "Open source")}${renderLink(`${docs}/`, "Docs")}</nav></header>
<main id="main" tabindex="-1"><h1>${title}</h1>${content}</main>
</body>
</html>`;
	return new Response(request.method === "HEAD" ? null : html, {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "public, max-age=60",
		},
	});
}
