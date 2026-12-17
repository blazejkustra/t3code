import * as NodeModule from "node:module";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { TARGETS_DIR, staleRuntime, writeLauncher } from "./AgentDeviceShim.ts";

/** Argent's home for T3 Code's server, apart from the user's own ~/.argent. */
export const argentHomeDir = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "device", "argent");

/** Argent's default for how long a hold lasts without a command. */
export const ARGENT_HOLD_IDLE_MINUTES = 60;

/** Set for every Argent process T3 Code starts. */
export const ARGENT_ENVIRONMENT = {
  ARGENT_DISABLE_UPDATE_CHECK: "1",
  ARGENT_TELEMETRY: "0",
} as const;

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

interface ArgentLauncherInput {
  readonly entryPath: string;
  readonly url: string;
  readonly token: string;
  readonly home: string;
  readonly session: string;
  readonly udid: string;
}

const launcherSource = (
  node: string,
  input: ArgentLauncherInput,
) => `import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
const entry = ${JSON.stringify(input.entryPath)};
const url = new URL(${JSON.stringify(input.url)});
const token = ${JSON.stringify(input.token)};
const boundUdid = ${JSON.stringify(input.udid)};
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
const failure = await fetch(new URL("/tools", url), {
  method: "HEAD",
  headers: { authorization: "Bearer " + token },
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
function argentArgs() {
  if (name === "help" && args.length > 1) return ["run", args[1], "--help"];
  if (["", "help", "--help", "-h"].includes(name)) return ["tools"];
  if (["run", "tools", "--version", "-v"].includes(name)) return args;
  return ["run", ...args];
}
function udidValue(flag, raw) {
  if (flag === "--udid") return raw;
  try { return JSON.parse(raw ?? ""); } catch { return undefined; }
}
function assertBoundDevice(command) {
  for (const [index, arg] of command.entries()) {
    const flag = ["--udid", "--udid-json"].find(known => arg === known || arg.startsWith(known + "="));
    if (!flag) continue;
    const value = udidValue(flag, arg === flag ? command[index + 1] : arg.slice(flag.length + 1));
    if (typeof value === "string" && value.toLowerCase() === boundUdid.toLowerCase()) continue;
    console.error("This command drives " + boundUdid + " only, so " + flag + " must name it or be left out. To drive another device, call device_open for it and use the command it returns.");
    process.exit(1);
  }
}
const command = argentArgs();
assertBoundDevice(command);
const env = {
  ...process.env,
  ...${JSON.stringify(ARGENT_ENVIRONMENT)},
  ELECTRON_RUN_AS_NODE: "1",
  ARGENT_TOOLS_URL: url.href,
  ARGENT_AUTH_TOKEN: token,
  ARGENT_HOME_DIR: ${JSON.stringify(input.home)},
  ARGENT_SESSION: ${JSON.stringify(input.session)},
  ARGENT_UDID: boundUdid,
};
const child = spawn(${JSON.stringify(node)}, [entry, ...command], { stdio: "inherit", env });
child.on("error", error => { console.error(error.message); process.exitCode = 1; });
child.on("exit", code => { process.exitCode = code ?? 1; });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
`;

/** A launcher that runs Argent tools as one session on one device, so agents pass no --udid. */
export const bindArgentLauncher = Effect.fn("Argent.bindLauncher")(function* (input: {
  readonly entryPath: string;
  readonly url: string;
  readonly token: string;
  readonly stateDir: string;
  readonly session: string;
  readonly udid: string;
}) {
  const path = yield* Path.Path;
  return yield* writeLauncher({
    stateDir: input.stateDir,
    dir: path.join(input.stateDir, TARGETS_DIR, input.session),
    command: "argent",
    source: (node) => launcherSource(node, { ...input, home: argentHomeDir(path, input.stateDir) }),
  });
});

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
    readonly toolsUrl?: string;
    readonly authToken?: string;
  }) => {
    readonly listTools: (options: { readonly signal: AbortSignal }) => Promise<unknown>;
    readonly callTool: (
      name: string,
      args: Record<string, unknown>,
      options: { readonly session: string; readonly signal: AbortSignal },
    ) => Promise<unknown>;
    readonly stopServer: () => Promise<boolean>;
  };
  readonly ArgentToolError: abstract new (...args: never) => Error & { readonly code?: string };
}

const requireInstalled = NodeModule.createRequire(import.meta.url);

/**
 * Argent's SDK from the install at `entryPath`, for the server in `homeDir`. Without `toolsUrl`,
 * only `stop` is safe: any other call starts a server of the SDK's own.
 */
export const makeArgentClient = Effect.fn("Argent.makeClient")(function* (input: {
  readonly entryPath: string;
  readonly homeDir: string;
  readonly toolsUrl?: string;
  readonly authToken?: string;
}) {
  const path = yield* Path.Path;
  const { sdk, client } = yield* Effect.try({
    try: () => {
      const sdk = requireInstalled(
        path.join(path.dirname(input.entryPath), "client.js"),
      ) as ArgentSdk;
      return { sdk, client: sdk.createArgentClient(input) };
    },
    catch: (cause) => new ArgentSdkError({ operation: "load", cause }),
  });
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
    release: (session: string, udid: string) => call("release-device", session, { udid }),
    stop: attempt("stopServer", () => client.stopServer()).pipe(
      Effect.timeout(Duration.seconds(15)),
    ),
  };
});
export type ArgentClient = Effect.Success<ReturnType<typeof makeArgentClient>>;
