import { describe, expect, it } from "vite-plus/test";

import {
  acceptsTrackSwitchRelease,
  cliArchiveTarCommand,
  cliReleaseAssetUrl,
  cliReleaseChannelOf,
  cliReleaseDownloadBaseUrl,
  cliReleaseIndexPageUrl,
  desktopUpdateChannelOf,
  newestCliReleaseVersion,
  parseChecksums,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("keeps the Codeup track and archive source when using upstream update helpers", () => {
    const version = "0.1.7-codeup.20261104.42";
    expect(desktopUpdateChannelOf(version)).toBe("codeup");
    expect(acceptsTrackSwitchRelease("0.1.7", "codeup", "0.1.7")).toBe(false);
    expect(cliReleaseAssetUrl(version, "SHA256SUMS")).toBe(
      `https://github.com/U4F5Va6c/t3code/releases/download/v${version}/SHA256SUMS`,
    );
    expect(
      cliReleaseAssetUrl(version, "SHA256SUMS", "https://mirror.example/releases?token=test"),
    ).toBe(`https://mirror.example/releases/v${version}/SHA256SUMS?token=test`);
  });

  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "preview", { includeDrafts: true })).toBe(
      "1.2.4-preview.20260912.9",
    );
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });

  it("keeps Codeup discovery and downloads on the Fork and ignores incomplete acceptance releases", () => {
    const version = "0.0.46-codeup.20261013.42";
    expect(cliReleaseChannelOf(version)).toBe("codeup");
    expect(cliReleaseIndexPageUrl(1, 100, "codeup")).toContain("repos/U4F5Va6c/t3code/releases");
    expect(cliReleaseDownloadBaseUrl(version)).toBe(
      `https://github.com/U4F5Va6c/t3code/releases/download/v${version}`,
    );
    const complete = {
      tag_name: `v${version}`,
      assets: ["codeup-release.json", "SHA256SUMS", "codeup-mac.yml"].map((name) => ({ name })),
    };
    expect(
      newestCliReleaseVersion(
        [
          { ...complete, tag_name: "v0.0.46-codeup.20261013.44", draft: true },
          { tag_name: "v0.0.46-codeup.20261013.43" },
          { ...complete, tag_name: `codeup-test-${version}` },
          complete,
        ],
        "codeup",
        { includeDrafts: true },
      ),
    ).toBe(version);
    expect(newestCliReleaseVersion([complete], "nightly")).toBeUndefined();
  });
});
