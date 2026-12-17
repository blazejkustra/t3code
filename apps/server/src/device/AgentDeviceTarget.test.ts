// oxlint-disable effecttsgo/node-builtin-import -- exercises concurrent real CLI subprocesses.
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  agentDeviceCloseOutcome,
  bindAgentDeviceLauncher,
  ensureAgentDeviceShim,
  pruneAgentDeviceLaunchers,
} from "./AgentDeviceShim.ts";
import { argentHoldsFile, argentHomeDir, argentServerFile, bindArgentLauncher } from "./Argent.ts";
import {
  agentDeviceConfigPath,
  agentDeviceSession,
  writeAgentDeviceConfig,
} from "./AgentDeviceTarget.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

/** A loopback port that accepts connections until the scope closes, like T3's device connection. */
const listeningPort = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<NodeNet.Server>((resolve) => {
        const server = NodeNet.createServer((socket) => socket.destroy());
        server.listen(0, "127.0.0.1", () => resolve(server));
      }),
  ),
  (server) => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
).pipe(Effect.map((server) => (server.address() as NodeNet.AddressInfo).port));

/** An Argent tool server that answers T3 Code's reachability check only for the token "secret". */
const argentServer = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<NodeHttp.Server>((resolve) => {
        const server = NodeHttp.createServer((request, response) => {
          response.statusCode = request.headers.authorization === "Bearer secret" ? 200 : 401;
          response.end();
        });
        server.listen(0, "127.0.0.1", () => resolve(server));
      }),
  ),
  (server) => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
).pipe(Effect.map((server) => (server.address() as NodeNet.AddressInfo).port));

const bindTestArgent = (entrySource: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-argent-" });
    const entryPath = path.join(dir, "cli.mjs");
    yield* fs.writeFileString(entryPath, entrySource);
    const port = yield* argentServer;
    const serverFile = argentServerFile(path, dir);
    yield* fs.makeDirectory(path.dirname(serverFile), { recursive: true });
    yield* fs.writeFileString(
      serverFile,
      JSON.stringify({ url: `http://127.0.0.1:${port}`, token: "secret", entryPath }),
    );
    const command = yield* bindArgentLauncher({
      entryPath,
      stateDir: dir,
      session: "t3-a",
      udid: "UDID-1",
      simulatorDevicesDir: path.join(dir, "Devices"),
    });
    const launch = (args: ReadonlyArray<string>) =>
      exec(process.execPath, [path.join(path.dirname(command), "argent-launcher.mjs"), ...args]);
    return { dir, launch };
  });

describe("host-bound agent commands", () => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "runs both desktop hops as Node with a stripped environment, preserving arguments and exit code",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-target-" });
        const dir = path.join(temp, "quotes '\" $HOME `literal`");
        yield* fs.makeDirectory(dir);
        const desktopApp = path.join(dir, "T3 Code");
        // Dropping Node mode after checking it forces each hop to set it independently.
        yield* fs.writeFileString(
          desktopApp,
          `#!/bin/sh
if [ "\${ELECTRON_RUN_AS_NODE:-}" != "1" ]; then
  echo "started the desktop app" >&2
  exit 134
fi
unset ELECTRON_RUN_AS_NODE
exec '${process.execPath.replaceAll("'", "'\"'\"'")}' "$@"
`,
        );
        yield* fs.chmod(desktopApp, 0o755);
        const entryPath = path.join(dir, "cli.mjs");
        yield* fs.writeFileString(
          entryPath,
          "console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 23;",
        );
        const shim = yield* ensureAgentDeviceShim({ entryPath, stateDir: dir }).pipe(
          Effect.provideService(HostProcess.ExecutablePath, desktopApp),
          Effect.provideService(HostProcess.IsExecutable, false),
        );
        const args = [
          "snapshot",
          "--config",
          path.join(dir, "config.json"),
          "--session",
          "a!b!c",
          "",
        ];
        const hostPath = (yield* HostProcess.Environment).PATH ?? "";
        yield* Effect.promise(() =>
          expect(
            exec(path.join(shim, "agent-device"), args, {
              env: { PATH: hostPath, HOME: temp },
            }),
          ).rejects.toMatchObject({ code: 23, stdout: `${JSON.stringify(args)}\n`, stderr: "" }),
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("binds one device's flags into its launcher and leaves help alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-bound-" });
      const entryPath = path.join(dir, "cli.mjs");
      yield* fs.writeFileString(entryPath, "console.log(JSON.stringify(process.argv.slice(2)));");
      const target = [
        "--platform",
        "ios",
        "--udid",
        "UDID-1",
        "--config",
        "/h.json",
        "--session",
        "t3-a",
      ];
      const command = yield* bindAgentDeviceLauncher({
        entryPath,
        stateDir: dir,
        session: "t3-a",
        targetArgs: target,
      });
      const shared = yield* ensureAgentDeviceShim({ entryPath, stateDir: dir });
      const launch = (launcher: string, args: ReadonlyArray<string>) =>
        exec(process.execPath, [path.join(launcher, "agent-device-launcher.mjs"), ...args]).then(
          (result) => JSON.parse(result.stdout),
        );
      const bound = path.dirname(command);
      expect(yield* Effect.promise(() => launch(bound, ["snapshot", "-i"]))).toEqual([
        "snapshot",
        "-i",
        ...target,
      ]);
      // A flag the agent passes itself wins over the bound one.
      expect(yield* Effect.promise(() => launch(bound, ["open", "--session", "mine"]))).toEqual([
        "open",
        "--session",
        "mine",
        "--platform",
        "ios",
        "--udid",
        "UDID-1",
        "--config",
        "/h.json",
      ]);
      expect(yield* Effect.promise(() => launch(bound, ["snapshot", "--session=mine"]))).toEqual([
        "snapshot",
        "--session=mine",
        "--platform",
        "ios",
        "--udid",
        "UDID-1",
        "--config",
        "/h.json",
      ]);
      // After `--` everything is text: no help, no overrides, and bound flags go before it.
      for (const text of [["--help"], ["literal text", "--session", "mine"]]) {
        expect(yield* Effect.promise(() => launch(bound, ["fill", "@e5", "--", ...text]))).toEqual([
          "fill",
          "@e5",
          ...target,
          "--",
          ...text,
        ]);
      }
      expect(
        yield* Effect.promise(() =>
          launch(shared, ["snapshot", "--config=/h.json", "--session=t3-a"]),
        ),
      ).toEqual(["snapshot", "--config=/h.json", "--session=t3-a"]);
      yield* Effect.promise(() =>
        expect(
          launch(shared, ["fill", "@e5", "--", "--config", "/h.json", "--session", "t3-a"]),
        ).rejects.toThrow("Call device_open first"),
      );
      for (const args of [["help", "gesture"], ["open", "--help"], ["record", "-h"], []]) {
        expect(yield* Effect.promise(() => launch(bound, args))).toEqual(args);
        expect(yield* Effect.promise(() => launch(shared, args))).toEqual(args);
      }
      yield* fs.remove(entryPath);
      yield* Effect.promise(() =>
        expect(launch(bound, ["snapshot"])).rejects.toThrow("Call device_open again"),
      );
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provideService(HostProcess.ExecutablePath, process.execPath),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );

  it.effect("binds an Argent launcher to T3 Code's server, its session, and its device", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-argent-bound-" });
      const entryPath = path.join(dir, "cli.mjs");
      yield* fs.writeFileString(
        entryPath,
        `const e = process.env; console.log(JSON.stringify({ args: process.argv.slice(2), url: e.ARGENT_TOOLS_URL, token: e.ARGENT_AUTH_TOKEN, session: e.ARGENT_SESSION, udid: e.ARGENT_UDID }));`,
      );
      const port = yield* argentServer;
      const serverFile = argentServerFile(path, dir);
      const writeServer = (token: string) =>
        fs
          .makeDirectory(path.dirname(serverFile), { recursive: true })
          .pipe(
            Effect.andThen(
              fs.writeFileString(
                serverFile,
                JSON.stringify({ url: `http://127.0.0.1:${port}`, token, entryPath }),
              ),
            ),
          );
      yield* writeServer("secret");
      const command = yield* bindArgentLauncher({
        entryPath,
        stateDir: dir,
        session: "t3-a",
        udid: "UDID-1",
      });
      const launch = (args: ReadonlyArray<string>) =>
        exec(process.execPath, [path.join(path.dirname(command), "argent-launcher.mjs"), ...args]);
      const result = JSON.parse((yield* Effect.promise(() => launch(["describe"]))).stdout);
      expect(result).toEqual({
        args: ["run", "describe"],
        url: `http://127.0.0.1:${port}`,
        token: "secret",
        session: "t3-a",
        udid: "UDID-1",
      });
      const argsFor = (input: ReadonlyArray<string>) =>
        Effect.promise(() => launch(input)).pipe(
          Effect.map((output) => JSON.parse(output.stdout).args),
        );
      expect(yield* argsFor(["--help"])).toEqual(["tools"]);
      expect(yield* argsFor(["help", "describe"])).toEqual(["run", "describe", "--help"]);
      expect(yield* argsFor(["boot-device", "--udid", "udid-1", "--force"])).toEqual([
        "run",
        "boot-device",
        "--udid",
        "udid-1",
        "--force",
      ]);
      expect(yield* argsFor(["run", "describe", "--udid=UDID-1"])).toEqual([
        "run",
        "describe",
        "--udid=UDID-1",
      ]);
      const refusesOtherDevice = (args: ReadonlyArray<string>) =>
        Effect.promise(() =>
          expect(launch(args)).rejects.toThrow("This command drives UDID-1 only"),
        );
      yield* refusesOtherDevice(["describe", "--udid", "UDID-2"]);
      yield* refusesOtherDevice(["run", "describe", "--device_id=UDID-2"]);
      yield* refusesOtherDevice(["describe", "--udid-json", '"UDID-2"']);
      // A server that does not accept T3 Code's token, such as another process on a reused port.
      yield* writeServer("stale");
      yield* Effect.promise(() =>
        expect(launch(["describe"])).rejects.toThrow("Call device_open again to restart it"),
      );
      yield* fs.remove(serverFile);
      yield* Effect.promise(() =>
        expect(launch(["describe"])).rejects.toThrow("Call device_open again to start it"),
      );
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provideService(HostProcess.ExecutablePath, process.execPath),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "lets --device_id name the bound simulator by an app's logical device id",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { dir, launch } = yield* bindTestArgent(
          "console.log(JSON.stringify(process.argv.slice(2)));",
        );
        const groups = path.join(dir, "Devices", "UDID-1", "data", "Containers", "Shared");
        const caches = path.join(groups, "SystemGroup", "GROUP", "Library", "Caches");
        yield* fs.makeDirectory(caches, { recursive: true });
        yield* fs.writeFileString(
          path.join(caches, "com.apple.lsdidentifiers.plist"),
          `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>LSVendors</key><dict><key>BundleID:com.example</key><dict>
<key>LSApplications</key><array><string>com.example.app</string></array>
<key>LSVendorIdentifier</key><string>2629D392-8CA3-42F2-9433-7697749CF681</string>
</dict></dict></dict></plist>`,
        );
        const logicalId = "56f8ecbd64c1b486e534c505bf8e98fafe122925";
        const refused = (args: ReadonlyArray<string>) =>
          Effect.promise(() =>
            expect(launch(args)).rejects.toThrow("This command drives UDID-1 only"),
          );
        const { stdout } = yield* Effect.promise(() =>
          launch(["debugger-log-registry", "--device_id", logicalId]),
        );
        expect(JSON.parse(stdout)).toEqual([
          "run",
          "debugger-log-registry",
          "--device_id",
          logicalId,
        ]);
        yield* refused(["debugger-log-registry", "--device_id", "b".repeat(40)]);
        yield* refused(["describe", "--udid", logicalId]);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.ExecutablePath, process.execPath),
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
  );

  it.effect("names the thread T3 Code gave the device's hold to when a command is refused", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { dir, launch } = yield* bindTestArgent(
        `if (process.argv.includes("tap")) process.exit(1);`,
      );
      yield* fs.writeFileString(
        path.join(dir, "client.js"),
        `export const getDeviceUsage = async ({ homeDir }) => homeDir === ${JSON.stringify(argentHomeDir(path, dir))} ? [{ id: "udid-1", heldBy: { session: "t3-parent" } }] : [];`,
      );
      yield* fs.writeFileString(
        argentHoldsFile(path, dir),
        JSON.stringify({
          "UDID-1": {
            session: "t3-parent",
            threadId: "thread:parent",
            thread: "'Parent' (threadId thread:parent)",
            since: 0,
          },
        }),
      );
      yield* Effect.promise(() =>
        expect(launch(["tap"])).rejects.toThrow(
          /T3 Code last gave this device's hold to thread 'Parent' \(threadId thread:parent\) \d+ min ago\./,
        ),
      );
      const { stderr } = yield* Effect.promise(() => launch(["describe"]));
      expect(stderr).toBe("");
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provideService(HostProcess.ExecutablePath, process.execPath),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );

  it("tells a released session from a close that failed or timed out", () => {
    const result = (code: number | null, stderr = "", timedOut = false) => ({
      stdout: "",
      stderr,
      code,
      timedOut,
    });
    expect(agentDeviceCloseOutcome(result(0))).toBe("closed");
    // A session that never ran `open` has nothing to release.
    expect(
      agentDeviceCloseOutcome(
        result(1, "Error (SESSION_NOT_FOUND): No active session. Run open first."),
      ),
    ).toBe("no-session");
    expect(
      agentDeviceCloseOutcome(result(1, "Error (COMMAND_FAILED): Remote daemon is unavailable")),
    ).toBe("failed");
    expect(agentDeviceCloseOutcome(result(null, "", true))).toBe("timed-out");
  });

  it.effect("prunes the launchers of ended sessions and keeps the shared one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-prune-" });
      const entryPath = path.join(stateDir, "cli.mjs");
      const shared = yield* ensureAgentDeviceShim({ entryPath, stateDir });
      const bind = (session: string) =>
        bindAgentDeviceLauncher({ entryPath, stateDir, session, targetArgs: [] });
      const kept = yield* bind("t3-open");
      const ended = yield* bind("t3-closed");
      yield* pruneAgentDeviceLaunchers({ stateDir, live: new Set(["t3-open"]) });
      expect(yield* fs.exists(kept)).toBe(true);
      expect(yield* fs.exists(path.dirname(ended))).toBe(false);
      expect(yield* fs.exists(shared)).toBe(true);
      yield* pruneAgentDeviceLaunchers({ stateDir, live: new Set() });
      expect(yield* fs.readDirectory(path.join(stateDir, "device", "targets"))).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provideService(HostProcess.ExecutablePath, process.execPath),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );

  it.effect("runs two hosts concurrently and only updates the reconnected host", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-target-" });
      const platform = yield* HostProcess.Platform;
      const dir = path.join(
        temp,
        platform === "win32" ? "paths with spaces" : "quotes '\" $HOME `literal`",
      );
      yield* fs.makeDirectory(dir);
      const entryPath = path.join(dir, "cli.mjs");
      yield* fs.writeFileString(
        entryPath,
        `import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
console.log(readFileSync(args[args.indexOf('--config') + 1], 'utf8'));
if (process.env.AGENT_DEVICE_DAEMON_BASE_URL) process.exit(2);`,
      );
      const shim = yield* ensureAgentDeviceShim({ entryPath, stateDir: dir });
      const files = yield* Effect.forEach(["mini", "android"], (host) =>
        agentDeviceConfigPath(dir, host, path),
      );
      const ports = [yield* listeningPort, yield* listeningPort, yield* listeningPort];
      for (const [index, file] of files.entries())
        yield* writeAgentDeviceConfig(dir, file, {
          baseUrl: `http://127.0.0.1:${ports[index]}`,
          token: `token-${index}`,
        });
      const invoke = (file: string) =>
        exec(
          platform === "win32" ? process.execPath : path.join(shim, "agent-device"),
          [
            ...(platform === "win32" ? [path.join(shim, "agent-device-launcher.mjs")] : []),
            "snapshot",
            "--config",
            file,
            "--session",
            "test-session",
          ],
          { env: { ...process.env, AGENT_DEVICE_DAEMON_BASE_URL: "http://wrong-host" } },
        ).then((result) => JSON.parse(result.stdout));
      expect(
        yield* Effect.forEach(files, (file) => Effect.promise(() => invoke(file)), {
          concurrency: "unbounded",
        }),
      ).toEqual([
        { daemonBaseUrl: `http://127.0.0.1:${ports[0]}`, daemonAuthToken: "token-0" },
        { daemonBaseUrl: `http://127.0.0.1:${ports[1]}`, daemonAuthToken: "token-1" },
      ]);
      const second = yield* fs.readFileString(files[1]!);
      yield* writeAgentDeviceConfig(dir, files[0]!, {
        baseUrl: `http://127.0.0.1:${ports[2]}`,
        token: "new",
      });
      expect((yield* Effect.promise(() => invoke(files[0]!))).daemonAuthToken).toBe("new");
      expect(yield* fs.readFileString(files[1]!)).toBe(second);
      // Hosts with a daemon per device get a file per device, apart from the host's own.
      const perDevice = yield* Effect.forEach(["udid-1", "udid-2"], (device) =>
        agentDeviceConfigPath(dir, "eas", path, device),
      );
      expect(new Set([...perDevice, yield* agentDeviceConfigPath(dir, "eas", path)]).size).toBe(3);
      expect(yield* agentDeviceSession("thread", "mini", "same-id")).not.toBe(
        yield* agentDeviceSession("thread", "android", "same-id"),
      );
      for (const args of [
        ["snapshot"],
        ["snapshot", "--config", files[0]!],
        ["snapshot", "--config", "help"],
        ["snapshot", "--config", files[0]!, "--session"],
      ]) {
        yield* Effect.promise(() =>
          expect(
            exec(process.execPath, [path.join(shim, "agent-device-launcher.mjs"), ...args]),
          ).rejects.toThrow("Call device_open first"),
        );
      }
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provideService(HostProcess.ExecutablePath, "/packaged/t3"),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
});
