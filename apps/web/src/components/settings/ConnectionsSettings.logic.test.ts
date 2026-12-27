import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";
import {
  getReleaseCheckStatus,
  isServerNetworkAccessible,
  resolveLocalVersionStatusLabel,
} from "./ConnectionsSettings.logic";

describe("getReleaseCheckStatus", () => {
  it.each([
    { label: "pending", data: null, isPending: true, isSuccess: false, expected: "checking" },
    { label: "failure", data: null, isPending: false, isSuccess: false, expected: "unavailable" },
    {
      label: "failure with stale data",
      data: "1.0.0",
      isPending: false,
      isSuccess: false,
      expected: "unavailable",
    },
    {
      label: "no installable release",
      data: null,
      isPending: false,
      isSuccess: true,
      expected: "unavailable",
    },
    {
      label: "current release",
      data: "1.0.0",
      isPending: false,
      isSuccess: true,
      expected: "confirmed",
    },
    {
      label: "available release",
      data: "1.0.1",
      isPending: false,
      isSuccess: true,
      expected: "confirmed",
    },
    { label: "refreshing", data: "1.0.0", isPending: true, isSuccess: true, expected: "checking" },
  ])("handles $label", ({ expected, ...query }) => {
    expect(getReleaseCheckStatus(query)).toBe(expected);
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("resolveLocalVersionStatusLabel", () => {
  const baseState: DesktopUpdateState = {
    enabled: true,
    channel: "latest",
    status: "up-to-date",
    currentVersion: "0.1.16",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: "2026-12-17T00:00:00.000Z",
    message: null,
    errorContext: null,
    canRetry: false,
    releaseNotes: [],
    omittedReleaseCount: 0,
  };

  it.each([
    { errorContext: "check", availableVersion: null, expected: "Could not check for updates" },
    { errorContext: "download", availableVersion: null, expected: "Update failed" },
    { errorContext: "download", availableVersion: "0.1.17", expected: "Update 0.1.17 available" },
  ] as const)("labels a failed $errorContext with $availableVersion", (row) => {
    expect(
      resolveLocalVersionStatusLabel({
        ...baseState,
        status: "error",
        errorContext: row.errorContext,
        availableVersion: row.availableVersion,
        canRetry: row.availableVersion !== null,
      }),
    ).toBe(row.expected);
  });
});
