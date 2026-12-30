import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { AgentInstallPage } from "@/components/agent-install-page";

afterEach(() => vi.unstubAllGlobals());

it("shows terminal setup on Linux", () => {
	vi.stubGlobal("navigator", {
		userAgent: "Linux",
		platform: "Linux x86_64",
		maxTouchPoints: 0,
	});

	const html = renderToStaticMarkup(<AgentInstallPage />);

	expect(html).toContain("Install from a terminal");
	expect(html).toContain("tedix setup agents");
	expect(html).not.toContain("Choose apps for this Mac");
});

it("shows the download section in a Mac browser", () => {
	vi.stubGlobal("navigator", {
		userAgent: "Macintosh",
		platform: "MacIntel",
		maxTouchPoints: 0,
	});

	const html = renderToStaticMarkup(<AgentInstallPage />);

	expect(html).toContain("Get the Tedix app for Mac");
	expect(html).toContain("Finding the latest version…");
	expect(html).not.toContain("Install from a terminal");
});

it("links to the app choice inside Tedix Desktop", () => {
	vi.stubGlobal("navigator", {
		userAgent: "TedixDesktop/1.0",
		platform: "MacIntel",
		maxTouchPoints: 0,
	});

	const html = renderToStaticMarkup(<AgentInstallPage />);

	expect(html).toContain("Choose apps for this Mac");
	expect(html).toContain('href="tedix://setup"');
	expect(html).not.toContain("Get the Tedix app for Mac");
});
