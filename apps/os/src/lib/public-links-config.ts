export const TEDIX_WEBSITE_URL = "https://tedix.dev";
export const TEDIX_CLI_INSTALL_URL = "https://downloads.tedix.dev/install.sh";

const TEDIX_DOCS_ORIGIN = "https://docs.tedix.dev";

export function tedixDocsUrl(path: string): string {
	return new URL(path, TEDIX_DOCS_ORIGIN).href;
}

export const TEDIX_DESKTOP_DOWNLOAD_URL = tedixDocsUrl(
	"/download#desktop-for-macos",
);

export const TEDIX_SUPERVISE_SETUP_URL = tedixDocsUrl(
	"/cli#set-up-codex-and-claude-code",
);
