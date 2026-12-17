import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { TARGETS_DIR, staleRuntime, writeLauncher } from "./AgentDeviceShim.ts";

/** Argent's home for T3 Code's server, apart from the user's own ~/.argent. */
export const argentHomeDir = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "device", "argent");

/** Where T3 Code records the Argent server it started; launchers read its url and token. */
export const argentServerFile = (path: Path.Path, stateDir: string) =>
  path.join(argentHomeDir(path, stateDir), "server.json");

/** Where T3 Code records which thread it gave each device's hold to, by udid; launchers read it. */
export const argentHoldsFile = (path: Path.Path, stateDir: string) =>
  path.join(argentHomeDir(path, stateDir), "holds.json");

export const ARGENT_HOLD_IDLE_MINUTES = 60;

export interface ArgentHold {
  readonly session: string;
  readonly threadId: string;
  /** The holding thread as agents read it: its title and id. */
  readonly thread: string;
  readonly since: number;
}

export const ArgentServerFile = Schema.Struct({
  url: Schema.String,
  token: Schema.String,
  entryPath: Schema.String,
});

export const decodeArgentServerFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ArgentServerFile),
);

/** The line `argent server start --json` prints once the server listens. */
export const decodeArgentServerStart = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ url: Schema.String, token: Schema.String })),
);

/** Top-level commands that would replace T3 Code's server, link, or setup. */
const MANAGED_COMMANDS = [
  "mcp",
  "init",
  "install",
  "update",
  "uninstall",
  "remove",
  "doctor",
  "e2e",
  "server",
  "lens",
  "link",
  "unlink",
  "enable",
  "disable",
  "flags",
  "providers",
  "config",
  "secrets",
  "telemetry",
  "cloud",
];

const launcherSource = (
  node: string,
  input: {
    readonly entryPath: string;
    readonly serverFile: string;
    readonly holdsFile: string;
    readonly home: string;
    readonly session: string;
    readonly udid: string;
    readonly simulatorDevicesDir: string;
  },
) => `import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
const entry = ${JSON.stringify(input.entryPath)};
const managed = ${JSON.stringify(MANAGED_COMMANDS)};
const args = process.argv.slice(2);
const name = args[0] ?? "";
if (managed.includes(name)) {
  console.error("T3 Code runs Argent's server and setup, so \`" + name + "\` is not available through this command. Run a tool by name, or run tools to list them.");
  process.exit(1);
}
if (!existsSync(entry)) {
  console.error(${JSON.stringify(staleRuntime("argent"))});
  process.exit(1);
}
let server;
try { server = JSON.parse(readFileSync(${JSON.stringify(input.serverFile)}, "utf8")); } catch {
  console.error("T3 Code's Argent server is not running. Call device_open again to start it.");
  process.exit(1);
}
const url = new URL(server.url);
const failure = await fetch(new URL("/tools", url), {
  method: "HEAD",
  headers: { authorization: "Bearer " + server.token },
  signal: AbortSignal.timeout(3000),
}).then(
  response => (response.ok ? undefined : "HTTP " + response.status),
  error => error.cause?.code ?? error.name,
);
if (failure === "EPERM" || failure === "EACCES") {
  console.error("This shell cannot reach T3 Code's Argent server at " + url.host + " (" + failure + "): a network sandbox is blocking localhost. Run this command again with network access, outside the sandbox.");
  process.exit(1);
}
if (failure) {
  console.error("T3 Code's Argent server at " + url.host + " is not reachable from this shell (" + failure + "). Call device_open again to restart it; if that succeeds and this repeats, this shell runs in a network sandbox, so run the command with network access, outside the sandbox.");
  process.exit(1);
}
const helpWords = ["", "help", "--help", "-h"];
const passThrough = ["run", "tools", "--version", "-v"];
function argentArgs() {
  if (name === "help" && args.length > 1) return ["run", args[1], "--help"];
  if (helpWords.includes(name)) return ["tools"];
  if (passThrough.includes(name)) return args;
  return ["run", ...args];
}
const boundUdid = ${JSON.stringify(input.udid)};
const deviceFlags = ["--udid", "--device_id", "--device-id", "--udid-json", "--device_id-json"];
function deviceValue(flag, raw) {
  if (!flag.endsWith("-json")) return raw;
  try { return JSON.parse(raw ?? ""); } catch { return undefined; }
}
function readPlist(file) {
  return JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
}
function inspectorId(vendorId, bundleId, mode) {
  return createHash("sha256").update("apple-" + vendorId + "-" + bundleId + "-" + mode).digest("hex").slice(0, 40);
}
function boundSimulatorDebuggerIds() {
  const groups = join(${JSON.stringify(input.simulatorDevicesDir)}, boundUdid, "data", "Containers", "Shared", "SystemGroup");
  const ids = new Set();
  try {
    for (const group of readdirSync(groups)) {
      const file = join(groups, group, "Library", "Caches", "com.apple.lsdidentifiers.plist");
      if (!existsSync(file)) continue;
      for (const vendor of Object.values(readPlist(file).LSVendors ?? {})) {
        for (const bundleId of vendor.LSApplications ?? []) {
          for (const mode of ["fusebox", "legacy"]) ids.add(inspectorId(vendor.LSVendorIdentifier, bundleId, mode));
        }
      }
    }
  } catch {}
  return ids;
}
function namesBoundDevice(flag, value) {
  if (value.toLowerCase() === boundUdid.toLowerCase()) return true;
  return flag.startsWith("--device") && boundSimulatorDebuggerIds().has(value.toLowerCase());
}
function assertBoundDevice(command) {
  for (const [index, token] of command.entries()) {
    const flag = deviceFlags.find(known => token === known || token.startsWith(known + "="));
    if (!flag) continue;
    const value = deviceValue(flag, token === flag ? command[index + 1] : token.slice(flag.length + 1));
    if (typeof value === "string" && namesBoundDevice(flag, value)) continue;
    console.error("This command drives " + boundUdid + " only, so " + flag + " must name it or be left out. To drive another device, call device_open for it and use the command it returns.");
    process.exit(1);
  }
}
const command = argentArgs();
assertBoundDevice(command);
const env = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: "1",
  ARGENT_TOOLS_URL: server.url,
  ARGENT_AUTH_TOKEN: server.token,
  ARGENT_HOME_DIR: ${JSON.stringify(input.home)},
  ARGENT_SESSION: ${JSON.stringify(input.session)},
  ARGENT_UDID: boundUdid,
  ARGENT_DISABLE_UPDATE_CHECK: "1",
};
function recordedHold() {
  try { return JSON.parse(readFileSync(${JSON.stringify(input.holdsFile)}, "utf8"))[boundUdid]; } catch { return undefined; }
}
async function heldBySession() {
  const { getDeviceUsage } = await import(pathToFileURL(join(dirname(entry), "client.js")).href);
  const usage = await getDeviceUsage({ homeDir: env.ARGENT_HOME_DIR });
  return usage.find(device => device.id.toLowerCase() === boundUdid.toLowerCase())?.heldBy?.session;
}
async function holderNote() {
  const hold = recordedHold();
  if (!hold || hold.session === env.ARGENT_SESSION) return undefined;
  if ((await heldBySession().catch(() => undefined)) !== hold.session) return undefined;
  const minutes = Math.round((Date.now() - hold.since) / 60000);
  return "T3 Code last gave this device's hold to thread " + hold.thread + " " + minutes + " min ago. That thread frees it with release-device or device_close; T3 Code also frees it once that thread is idle and another thread calls device_open.";
}
const child = spawn(${JSON.stringify(node)}, [entry, ...command], { stdio: "inherit", env });
child.on("error", error => { console.error(error.message); process.exitCode = 1; });
child.on("close", async code => {
  const note = code === 0 ? undefined : await holderNote();
  if (note) console.error(note);
  process.exitCode = code ?? 1;
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
`;

/** A launcher that runs Argent tools as one session on one device, so agents pass no --udid. */
export const bindArgentLauncher = Effect.fn("Argent.bindLauncher")(function* (input: {
  readonly entryPath: string;
  readonly stateDir: string;
  readonly session: string;
  readonly udid: string;
  readonly simulatorDevicesDir?: string;
}) {
  const path = yield* Path.Path;
  return yield* writeLauncher({
    stateDir: input.stateDir,
    dir: path.join(input.stateDir, TARGETS_DIR, input.session),
    command: "argent",
    source: (node) =>
      launcherSource(node, {
        entryPath: input.entryPath,
        serverFile: argentServerFile(path, input.stateDir),
        holdsFile: argentHoldsFile(path, input.stateDir),
        home: argentHomeDir(path, input.stateDir),
        session: input.session,
        udid: input.udid,
        simulatorDevicesDir:
          input.simulatorDevicesDir ??
          path.join(NodeOS.homedir(), "Library", "Developer", "CoreSimulator", "Devices"),
      }),
  });
});

export const isArgentLauncher = (launcher: string) => /(^|[\\/])argent(\.cmd)?$/.test(launcher);

export type ArgentClaimOutcome = "held" | "in-use" | "failed";

export class ArgentSdkError extends Schema.TaggedError<ArgentSdkError>()("ArgentSdkError", {
  operation: Schema.String,
  /** The `ArgentToolError` code, when the tool-server sent one. */
  code: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {}

/** The part of Argent's SDK, `@swmansion/argent/client`, that T3 Code calls. */
interface ArgentSdk {
  readonly createArgentClient: (options: {
    readonly homeDir: string;
    readonly toolsUrl: string;
    readonly authToken: string;
  }) => {
    readonly listTools: (options: { readonly signal: AbortSignal }) => Promise<unknown>;
    readonly callTool: (
      name: string,
      args: Record<string, unknown>,
      options: { readonly session: string; readonly signal: AbortSignal },
    ) => Promise<unknown>;
    readonly stopServer: () => Promise<boolean>;
  };
  readonly getDeviceUsage: (options: {
    readonly homeDir: string;
  }) => Promise<
    ReadonlyArray<{ readonly id: string; readonly heldBy?: { readonly session: string } }>
  >;
  readonly ArgentToolError: abstract new (...args: never) => Error & { readonly code?: string };
}

const requireInstalled = NodeModule.createRequire(import.meta.url);

/** Argent's SDK from the install at `entryPath`, calling the tool-server it started in `homeDir`. */
export const makeArgentClient = Effect.fn("Argent.makeClient")(function* (input: {
  readonly entryPath: string;
  readonly homeDir: string;
  readonly toolsUrl: string;
  readonly authToken: string;
}) {
  const path = yield* Path.Path;
  const sdk = yield* Effect.try({
    try: () => requireInstalled(path.join(path.dirname(input.entryPath), "client.js")) as ArgentSdk,
    catch: (cause) => new ArgentSdkError({ operation: "load", cause }),
  });
  const client = sdk.createArgentClient(input);
  const attempt = <A>(operation: string, run: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        new ArgentSdkError({
          operation,
          code: cause instanceof sdk.ArgentToolError ? cause.code : undefined,
          cause,
        }),
    });
  const call = (tool: string, session: string, args: Record<string, unknown>) =>
    attempt(tool, (signal) => client.callTool(tool, args, { session, signal })).pipe(
      Effect.timeout(Duration.seconds(30)),
    );
  return {
    healthy: attempt("listTools", (signal) => client.listTools({ signal })).pipe(
      Effect.timeout(Duration.seconds(5)),
      Effect.retry({ times: 1 }),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ),
    claim: (session: string, udid: string) =>
      call("claim-device", session, { udid, hold: true }).pipe(
        Effect.as<ArgentClaimOutcome>("held"),
        Effect.catchIf(
          (error) => error._tag === "ArgentSdkError" && error.code === "DEVICE_IN_USE",
          () => Effect.succeed<ArgentClaimOutcome>("in-use"),
        ),
      ),
    /** Without `udid`, releases every device the session holds. */
    release: (session: string, udid?: string) =>
      call("release-device", session, udid === undefined ? {} : { udid }),
    heldBy: (udid: string) =>
      attempt("getDeviceUsage", () => sdk.getDeviceUsage({ homeDir: input.homeDir })).pipe(
        Effect.map(
          (devices) =>
            devices.find((device) => device.id.toLowerCase() === udid.toLowerCase())?.heldBy
              ?.session,
        ),
      ),
    stop: attempt("stopServer", () => client.stopServer()),
  };
});
export type ArgentClient = Effect.Success<ReturnType<typeof makeArgentClient>>;

/** A client for the Argent server T3 Code recorded in `stateDir`, from the install that started it. */
export const recordedArgentClient = Effect.fn("Argent.recordedClient")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* fs
    .readFileString(argentServerFile(path, stateDir))
    .pipe(Effect.flatMap(decodeArgentServerFile));
  return yield* makeArgentClient({
    entryPath: server.entryPath,
    homeDir: argentHomeDir(path, stateDir),
    toolsUrl: server.url,
    authToken: server.token,
  });
});
