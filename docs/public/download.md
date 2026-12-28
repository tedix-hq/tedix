---
sidebar:
  order: 14
title: "Download Tedix"
topic: "Getting started"
resource_type: reference
description: "Download Tedix Desktop for Apple Silicon or Intel, or install the Tedix CLI on macOS and Linux."
summary: "Choose the Tedix Desktop installer or command-line tool"
read_when:
  - Downloading Tedix for a Mac or Linux computer
  - Downloading an exact release or checking what changed
visibility: public
---

# Download Tedix

## Desktop for macOS

| Your Mac              | Latest installer                                                                                           |
| --------------------- | ---------------------------------------------------------------------------------------------------------- |
| Apple chip (M-series) | [Download for a Mac with an Apple chip](https://downloads.tedix.dev/desktop/latest/Tedix-darwin-arm64.dmg) |
| Intel chip            | [Download for a Mac with an Intel chip](https://downloads.tedix.dev/desktop/latest/Tedix-darwin-x64.dmg)   |

Open **Apple menu → About This Mac** to check your chip. Open the downloaded
file, drag **Tedix** onto **Applications**, then open it from that folder.
See [Set up Tedix Desktop](./desktop-app.md) for the remaining steps.

## Command-line tool

For macOS and Linux, run:

```bash
curl -fsSL https://downloads.tedix.dev/install.sh | sh
```

The installer selects the binary for your system. See the
[CLI installation guide](./cli.md) for manual downloads and verification.

## Releases

- **Desktop:** the [Desktop release history](https://tedix.dev/releases/) lists
  recent Mac builds. Each entry links to both installers and to a file with the
  SHA-256 checksum of every download.
- **Command-line tool:** each
  [CLI release on GitHub](https://github.com/tedix-hq/tedix/releases) has
  version notes and downloads for macOS and Linux.
