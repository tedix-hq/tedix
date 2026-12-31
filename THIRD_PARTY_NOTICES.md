# Third-Party Notices

This repository includes the third-party code listed below. Add an entry when
you copy or patch third-party code; every dependency patch must be named here
as "a patch to <package> <version>" (`bun run oss:check` enforces it).

## browser-sign-in-import

The Desktop app's code that finds other browsers' profiles and reads their cookie files is adapted from a multi-agent app's browser import, under the MIT License; its copyright line is in the license text.

License: MIT (`LICENSES/third-party/browser-import-MIT.txt`)

## cloudflare-agents-facet-lifecycle-alarm-transport

Includes a patch to agents 0.38.1 that preserves admission checks and exposes disposal on renewing Workflow stubs, Copyright (c) 2025 Cloudflare, Inc., under the MIT License.

License: MIT (`LICENSES/third-party/cloudflare-agents-MIT.txt`)

## cloudflare-computer-sqlite-test-storage

Includes a bun:sqlite adaptation of Cloudflare Computer's SQLite-backed Durable Object storage fixture, Copyright (c) 2026 Cloudflare, Inc., under the MIT License.

License: MIT (`LICENSES/third-party/cloudflare-computer-MIT.txt`)

## cloudflare-kumo-highlighter-on-demand

Includes a patch to @cloudflare/kumo 2.22.0 that loads the code highlighter only when a page asks for a language, Copyright (c) 2026 Cloudflare, Inc., under the MIT License.

License: MIT (`LICENSES/third-party/cloudflare-kumo-MIT.txt`)

## cloudflare-os-adapted-primitives

Includes modified logging, compaction, operational-transform, and theme primitives from Cloudflare OS under the Apache License 2.0.

License: Apache-2.0 (`LICENSES/third-party/cloudflare-os-Apache-2.0.txt`)

## earendil-chord-delta

Includes a bundled copy of the delta module of @earendil-works/chord 1.12.0, unchanged, which workspace apps import as `tedix:delta`, Copyright (c) 2026 Earendil Inc., under the MIT License.

License: MIT (`LICENSES/third-party/earendil-pi-MIT.txt`)

## earendil-pi-env

The macOS builds of the Tedix CLI include the unmodified `pi-env` program of @earendil-works/pi-env 1.12.0, which keeps live terminals open, Copyright (c) 2026 Earendil Inc., under the MIT License.

License: MIT (`LICENSES/third-party/earendil-pi-MIT.txt`)

## emdash-admin-editor

Includes a patch to `@emdash-cms/admin` 1.8.0 that shows labeled block fields in the revision viewer, including images, rich text, and nested repeater items, and adds a phone-width draft preview to the content editor, Copyright 2026 Cloudflare Inc., under the MIT License. The shared patch is at `apps/cms/templates/tedix/patches/@emdash-cms/admin@1.8.0.patch`.

License: MIT (`LICENSES/third-party/emdash-cloudflare-MIT.txt`)

## emdash-blog-scaffold

Includes modified presentation and seed from EmDash templates/blog-cloudflare at revision b66d3d18df5ce8eb86fddba91d66ac3495c2cdfe, Copyright 2026 Cloudflare Inc., under the MIT License. Tedix supplies hosting, authentication and trusted plugin integration; local provenance is recorded in apps/cms/templates/blog/UPSTREAM.md.

License: MIT (`apps/cms/templates/blog/LICENSE`)

## emdash-cloudflare-collection-deletion-guard

Includes a patch to @emdash-cms/cloudflare 1.5.0 that guards collection deletion and widens the Kumo peer range, Copyright 2026 Cloudflare Inc., under the MIT License.

Includes a patch to @emdash-cms/cloudflare 1.6.0 that guards collection deletion, Copyright 2026 Cloudflare Inc., under the MIT License.

Includes a patch to @emdash-cms/cloudflare 1.7.0 that guards collection deletion, Copyright 2026 Cloudflare Inc., under the MIT License.

Includes a patch to @emdash-cms/cloudflare 1.7.1 that guards collection deletion, Copyright 2026 Cloudflare Inc., under the MIT License.

Includes a patch to @emdash-cms/cloudflare 1.8.0 that guards collection deletion, Copyright 2026 Cloudflare Inc., under the MIT License.

License: MIT (`LICENSES/third-party/emdash-cloudflare-MIT.txt`)

## emdash-core-collection-deletion-guard

Includes a patch to emdash 1.5.0 that preserves guarded collection deletion, import fencing, the Durable Object transaction bypass, external provider roles for first users, native atomic menu replacement, and normalized content validation on publish and revision restore, Copyright 2026 Cloudflare Inc., under the MIT License.

Includes a patch to emdash 1.6.0 that preserves guarded collection deletion, import fencing, the Durable Object transaction bypass, external provider roles for first users, native atomic menu replacement, and normalized content validation on publish and revision restore, Copyright 2026 Cloudflare Inc., under the MIT License.

Includes a patch to emdash 1.7.0 that preserves guarded collection deletion, import fencing, the Durable Object transaction bypass, external provider roles for first users, native atomic menu replacement, and normalized content validation on publish and revision restore, Copyright 2026 Cloudflare Inc., under the MIT License.

Includes a patch to emdash 1.7.1 that carries these same changes forward, Copyright 2026 Cloudflare Inc., under the MIT License.

Includes a patch to emdash 1.8.0 that carries these same changes forward, Copyright 2026 Cloudflare Inc., under the MIT License.

License: MIT (`LICENSES/third-party/emdash-cloudflare-MIT.txt`)

## emdash-forms-submission-privacy-and-retention

Includes a patch to @emdash-cms/plugin-forms 0.2.13 that excludes raw visitor IPs from stored submissions, defaults new forms to 30-day retention, keeps form and submission routes admin-only and widens the Kumo peer range, Copyright 2026 Cloudflare Inc., under the MIT License.

Includes a patch to @emdash-cms/plugin-forms 0.2.14 that excludes raw visitor IPs from stored submissions, defaults new forms to 30-day retention, keeps form and submission routes admin-only and widens the Kumo peer range, Copyright 2026 Cloudflare Inc., under the MIT License.

Includes a patch to @emdash-cms/plugin-forms 0.2.15 that excludes raw visitor IPs from stored submissions, defaults new forms to 30-day retention, keeps form and submission routes admin-only and widens the Kumo peer range, Copyright 2026 Cloudflare Inc., under the MIT License.

Includes a patch to @emdash-cms/plugin-forms 0.2.16 that excludes raw visitor IPs from stored submissions, defaults new forms to 30-day retention, keeps form and submission routes admin-only, adds rate limiting and spam filtering, and widens the Kumo peer range, Copyright 2026 Cloudflare Inc., under the MIT License.

Includes a patch to @emdash-cms/plugin-forms 0.2.17 that excludes raw visitor IPs from stored submissions, defaults new forms to 30-day retention, keeps form and submission routes admin-only, adds rate limiting and spam filtering, and widens the Kumo peer range, Copyright 2026 Cloudflare Inc., under the MIT License.

License: MIT (`LICENSES/third-party/emdash-cloudflare-MIT.txt`)

## emdash-marketing-scaffold

Includes modified presentation and seed from EmDash templates/marketing-cloudflare at revision b66d3d18df5ce8eb86fddba91d66ac3495c2cdfe, Copyright 2026 Cloudflare Inc., under the MIT License. Tedix supplies hosting, authentication and trusted plugin integration; local provenance is recorded in apps/cms/templates/marketing/UPSTREAM.md.

License: MIT (`apps/cms/templates/marketing/LICENSE`)

## emdash-portfolio-scaffold

Includes modified presentation and seed from EmDash templates/portfolio-cloudflare at revision b66d3d18df5ce8eb86fddba91d66ac3495c2cdfe, Copyright 2026 Cloudflare Inc., under the MIT License. Tedix supplies hosting, authentication and trusted plugin integration; local provenance is recorded in apps/cms/templates/portfolio/UPSTREAM.md.

License: MIT (`apps/cms/templates/portfolio/LICENSE`)

## emdash-starter-scaffold

Includes modified presentation and seed from EmDash templates/starter-cloudflare at revision b66d3d18df5ce8eb86fddba91d66ac3495c2cdfe, Copyright 2026 Cloudflare Inc., under the MIT License. Tedix supplies hosting, authentication and trusted plugin integration; local provenance is recorded in apps/cms/templates/starter/UPSTREAM.md.

License: MIT (`apps/cms/templates/starter/LICENSE`)

## ink-text-input-composer

Includes a modified input rendering implementation from ink-text-input 6.0.0, Copyright (c) Vadim Demedes, under the MIT License.

License: MIT (`LICENSES/third-party/ink-text-input-MIT.txt`)

## localdive-voice-turns

The Desktop app's rules for speaking while a Control Mac task runs, apps/desktop/src/mac-turns.ts, are adapted from LocalDive at revision 06b0ed2, under the Apache License 2.0.

License: Apache-2.0 (`LICENSES/third-party/localdive-Apache-2.0.txt`)

## mcp-reference-memory-license

Includes a patch to @modelcontextprotocol/server-memory 2.2.4 that records the packaged upstream LICENSE as the SPDX expression `Apache-2.0 AND MIT` in the manifest. The packaged LICENSE retains upstream's CC-BY-4.0 documentation notice.

License: Apache-2.0 AND MIT, Copyright (c) 2024-2025 Model Context Protocol a Series of LF Projects, LLC.

## openclaw-agent-skills

Includes modified debugging and test-audit agent skill instructions from OpenClaw at revision c8931b32d3d, Copyright (c) 2026 OpenClaw Foundation, under the MIT License. They live in .agents/skills/debug-tedix-run/SKILL.md and .agents/skills/test-audit/SKILL.md.

License: MIT (`LICENSES/third-party/openclaw-MIT.txt`)

## opensky-voice-commands

The Desktop app's short spoken commands, apps/desktop/src/mac-commands.ts, and the room level in apps/desktop/native/mac-speech/main.swift follow the rules of OpenSky at revision 092e73f, Copyright (c) 2026 Saad Kamal and Opensky contributors, under the MIT License.

License: MIT (`LICENSES/third-party/opensky-MIT.txt`)

## postgres-macos-programs

The Tedix Mac app bundles EnterpriseDB's macOS build of PostgreSQL 17.12, packaged by zonkyio, with the OpenSSL, ICU, MIT Kerberos, libxml2, Zstandard, LZ4, zlib and GNU libiconv libraries it loads. This repository holds only the script that downloads them, apps/desktop/scripts/package-postgres.ts.

License: PostgreSQL License and each library's own license (`LICENSES/third-party/postgres-macos.txt`)
