import {
  DeviceHostId,
  DeviceId,
  type DeviceHostSummary,
  type DeviceSummary,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import { type ArgentClaimOutcome, argentClaimOutcome } from "../../../device/Argent.ts";
import type * as DeviceService from "../../../device/DeviceService.ts";
import { argentQuickStart, deviceIdNote, resolveHostId } from "./handlers.ts";

const hosts = [
  { id: "local", label: "This machine" },
  { id: "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d", label: "oliverMac" },
].map((host): DeviceHostSummary => ({
  ...host,
  kind: host.id === "local" ? "local" : "ssh",
  platforms: [],
  hubInstalled: true,
  agentDeviceInstalled: true,
}));

describe("device tool helpers", () => {
  it.effect("resolves a host by exact id or case-insensitive label", () =>
    Effect.gen(function* () {
      const mac = "0dc4f37b-5e0a-4f4c-9a51-0c6b8e8a1f2d";
      expect(yield* resolveHostId(hosts, undefined)).toBeUndefined();
      expect(yield* resolveHostId([...hosts, { ...hosts[1]!, label: "local" }], "local")).toBe(
        "local",
      );
      expect(yield* resolveHostId(hosts, mac)).toBe(mac);
      expect(yield* resolveHostId(hosts, "olivermac")).toBe(mac);
    }),
  );
});

describe("Argent quick start", () => {
  const device: DeviceSummary = {
    hostId: DeviceHostId.make("local"),
    id: DeviceId.make("UDID-1"),
    platform: "ios",
    name: "iPhone 17",
    version: "26.0",
    booted: true,
    physical: false,
  };
  const quickStart = (
    claim: Parameters<typeof argentQuickStart>[2],
    holders: Array<string> = [],
    now = 0,
  ) => argentQuickStart(device, "/targets/t3-a/argent", claim, holders, "darwin", "0.38.0", now);
  const claim = (outcome: ArgentClaimOutcome, rest: Partial<DeviceService.ArgentClaim> = {}) => ({
    outcome,
    holder: undefined,
    previous: undefined,
    takenFromParent: false,
    ...rest,
  });

  it("names the thread last given the hold, how long ago, and how a hold ends", () => {
    const text = quickStart(
      claim("in-use", {
        holder: {
          session: "t3-b",
          threadId: "thread:delegated-task:b",
          thread: "'Search' (threadId thread:delegated-task:b)",
          since: 0,
        },
      }),
      [],
      12 * 60_000,
    );
    expect(text).toContain(
      "T3 Code last gave this device's hold to thread 'Search' (threadId thread:delegated-task:b), 12 min ago. A thread keeps its hold until it runs release-device or device_close",
    );
  });

  it("tells a child that took its parent's hold to restart the app before verifying", () => {
    const text = quickStart(
      claim("held", { previous: "'Parent' (threadId thread:p)", takenFromParent: true }),
    );
    expect(text).toContain("moved this device's hold from your parent thread 'Parent'");
    expect(text).toContain("restart-app --bundleId <id> before you verify");
    expect(text).toContain("Argent drops a hold after 60 min without a command");
  });

  it("treats an Argent without claim-device as unable to reserve devices", () => {
    expect(argentClaimOutcome(404)).toBe("unsupported");
    const text = quickStart(claim(argentClaimOutcome(404)));
    expect(text).toContain("This Argent version cannot reserve devices");
    expect(text).not.toContain("claim-device");
  });

  it("shows the coordinate flow until the installed Argent has element refs", () => {
    const flow = (version: string) =>
      argentQuickStart(device, "/targets/t3-a/argent", claim("held"), [], "darwin", version, 0);
    expect(flow("0.38.0")).toContain("gesture-tap --x 0.5 --y 0.9");
    expect(flow("0.38.0")).not.toContain("--ref");
    expect(flow("0.38.0")).not.toContain("list-apps");
    expect(flow("0.38.1-next.77")).not.toContain("--ref");
    expect(flow("0.39.0")).toContain("gesture-tap --ref e3 --diff");
    expect(flow("0.39.0")).not.toContain("--x 0.5");
  });
});

describe("device ids", () => {
  it("tells the agent the new id of a booted Android AVD", () => {
    expect(deviceIdNote(DeviceId.make("MDN-android"), DeviceId.make("emulator-5554"))).toEqual([
      "This device's id is now emulator-5554; use it for later device tool calls.",
    ]);
    expect(deviceIdNote(DeviceId.make("UDID-1"), DeviceId.make("UDID-1"))).toEqual([]);
  });
});
