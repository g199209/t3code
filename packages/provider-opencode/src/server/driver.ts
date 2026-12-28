import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { AcpRegistryOperationError } from "@t3tools/contracts/acpRegistry";
import { AbsolutePath } from "@opencode/client/effect";
import { SessionsCursor } from "@opencode/protocol/groups/session";
import { OpenCodeSettings } from "../settings.ts";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as OpenCode2TextGeneration from "./v2/textGeneration.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as OpenCode2AdapterV2 from "./v2/adapter.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { resolveNativeBinary, startNativeService } from "./v2/OpenCode2Service.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { openCodeUsageReader, type OpenCodeUsageReaderEnv } from "./usage.ts";
import { withUsageAccess, workspaceUsage } from "@t3tools/provider-core/server/usageLimits";
import { readOpenCodeGoUsageLimits } from "./usageLimits.ts";
import { loadOpenCode2Catalog, loadOpenCode2DirectoryCatalog } from "./openCode2Catalog.ts";
import {
  checkOpenCodeProviderStatus,
  followOpenCode2Scans,
  loadOpenCode2Workspace,
  makeOpenCode2CatalogWatch,
  makeOpenCode2ModelLoader,
  makePendingOpenCodeProvider,
  openCode2CommandsToServerProviderSlashCommands,
  openCode2ProviderModels,
  openCode2SkillsToServerProviderSkills,
  readSettledOpenCode2Catalog,
  withOpenCode2Catalog,
  type OpenCode2Model,
} from "./status.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import {
  makeOpenCodeRuntimeProbe,
  probeOpenCodeBinary,
  type ProbedOpenCode,
} from "./versionProbe.ts";
import * as OpenCode2Client from "./v2/OpenCode2ClientService.ts";
import * as OpenCode2Server from "./v2/OpenCode2Server.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { providerProbeEnvironment } from "@t3tools/provider-core/server/snapshotProbe";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeManualOnlyProviderMaintenanceCapabilities,
  makePackageManagedProviderMaintenanceResolver,
  normalizeCommandPath,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
const decodeOpenCodeSettings = Schema.decodeSync(OpenCodeSettings);
const decodeSessionsCursor = Schema.decodeEffect(SessionsCursor);
const encodeSessionsCursor = Schema.encodeEffect(SessionsCursor);

const DRIVER_KIND = ProviderDriverKind.make("opencode");

function isOpenCodeNativeCommandPath(commandPath: string): boolean {
  const normalized = normalizeCommandPath(commandPath);
  return (
    normalized.endsWith("/.opencode/bin/opencode") ||
    normalized.endsWith("/.opencode/bin/opencode.exe")
  );
}

function openCodeNativeHome(commandPath: string): string | null {
  const slashed = commandPath.replaceAll("\\", "/");
  const match = /\/\.opencode\/bin\/opencode(?:\.exe)?$/i.exec(slashed);
  if (!match) return null;
  return match.index === 0 ? "/" : slashed.slice(0, match.index);
}

/** Update only within the installed package generation; 2.x converts the shared database in place. */
export const openCodeUpdateFor = (generation: ProbedOpenCode["generation"]) =>
  makePackageManagedProviderMaintenanceResolver({
    provider: DRIVER_KIND,
    npmPackageName: generation === "v2" ? "@opencode/cli" : "opencode-ai",
    nativeUpdate: {
      // `isOpenCodeNativeCommandPath` is the curl installer's own binary. Name the
      // method so OpenCode does not have to infer it from `process.execPath`, which
      // fails when the binary is launched through a wrapper or shim.
      args: ["upgrade", "--method", "curl"],
      isCommandPath: isOpenCodeNativeCommandPath,
      requiresCommandPath: true,
      // The curl installer writes to `$HOME/.opencode/bin`, so point HOME at the install it replaces.
      env: (context) => {
        const home =
          openCodeNativeHome(context.realCommandPath) ??
          openCodeNativeHome(context.resolvedCommandPath);
        return home ? { HOME: home } : {};
      },
    },
    // mise's `opencode` follows releases into 2.x, so it would upgrade 1.x across that line.
    mise: { tool: "opencode", upgrade: generation === "v2" },
  });

// An unread catalog keeps what the registry found before rather than the machine catalog.
function workspaceModelsFor(
  machineModels: ReadonlyArray<ServerProviderModel>,
  cwdModels: Option.Option<ReadonlyArray<ServerProviderModel>>,
) {
  if (Option.isNone(cwdModels)) return { workspaceModelsPending: true };
  return Equal.equals(cwdModels.value, machineModels)
    ? {}
    : { models: cwdModels.value, workspaceModels: cwdModels.value };
}

export type OpenCodeDriverEnv =
  | ProviderHost.ProviderHost
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | OpenCodeRuntime.OpenCodeRuntime
  | Path.Path;

export const OpenCodeDriver: ProviderDriver<
  OpenCodeSettings,
  OpenCodeDriverEnv,
  OpenCodeUsageReaderEnv
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "OpenCode",
    supportsMultipleInstances: true,
  },
  configSchema: OpenCodeSettings,
  defaultConfig: (): OpenCodeSettings => decodeOpenCodeSettings({}),
  usage: openCodeUsageReader,
  create: Effect.fn("OpencodeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    usageAccess = Effect.succeed(false),
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const openCodeRuntime = yield* OpenCodeRuntime.OpenCodeRuntime;
    const agentScope = yield* AgentScope;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const digest = yield* Digest.Digest;
    const host = yield* ProviderHost.ProviderHost;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const home = yield* HostProcess.HomeDirectory;
    const registrationPath =
      processEnv.OPENCODE_SERVICE_FILE ??
      pathService.join(
        processEnv.XDG_STATE_HOME || pathService.join(home, ".local", "state"),
        "opencode",
        "service.json",
      );
    const effectiveConfig: OpenCodeSettings = {
      ...config,
      enabled,
      binaryPath: yield* resolveNativeBinary(config.binaryPath, processEnv),
      serverUrl: "",
      serverPassword: "",
    };
    const readRegistration = OpenCode2Server.readRegistration(
      fileSystem.readFileString(registrationPath),
    );
    const startService = startNativeService(effectiveConfig.binaryPath, processEnv).pipe(
      Effect.provideService(AgentScope, agentScope),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, openCodeRuntime),
    );
    const registration = fileSystem.exists(registrationPath).pipe(
      Effect.mapError(
        (cause) =>
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "server.info",
            detail: "Could not inspect the native OpenCode service registration.",
            cause,
          }),
      ),
      Effect.flatMap((exists) =>
        exists ? readRegistration : startService.pipe(Effect.andThen(readRegistration)),
      ),
    );
    const openCode2Server = yield* OpenCode2Server.make({
      binaryPath: effectiveConfig.binaryPath,
      serverUrl: "",
      serverPassword: "",
      directory: host.paths.cwd,
      environment: processEnv,
      shared: true,
      registration,
      recoverNativeService: startService,
    }).pipe(
      Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, openCodeRuntime),
      Effect.provideService(
        OpenCode2Client.OpenCode2Client,
        yield* OpenCode2Client.makeLazy.pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
        ),
      ),
    );
    const runtimeProbe = yield* makeOpenCodeRuntimeProbe(
      openCode2Server
        .withConnection(({ version }) => Effect.succeed({ generation: "v2" as const, version }))
        .pipe(Effect.scoped),
    );
    const resolveMaintenance = () =>
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({
          provider: DRIVER_KIND,
          packageName: null,
        }),
      );
    const nativeAdapter = yield* OpenCode2AdapterV2.make(instanceId).pipe(
      Effect.provideService(OpenCode2Server.OpenCode2Server, openCode2Server),
    );
    const orchestrationAdapter = {
      ...nativeAdapter,
      getCapabilities: Effect.fn("OpenCodeDriver.getCapabilities")(function* () {
        const capabilities = yield* nativeAdapter.getCapabilities();
        const version = Option.getOrUndefined(yield* runtimeProbe.lastSuccess)?.version;
        return {
          ...capabilities,
          turns: {
            ...capabilities.turns,
            supportsNativeGoals:
              capabilities.turns.supportsNativeGoals ??
              (version !== undefined && compareSemverVersions(version, "2.2.5") >= 0),
          },
        };
      }),
    };
    const catalogWatch = yield* makeOpenCode2CatalogWatch(processEnv);
    // An external server may not have the host's cwd; without a location it uses its own default.
    const machineDirectory = (connection: OpenCode2Server.OpenCode2Connection) =>
      connection.external ? undefined : host.paths.cwd;
    const followMachineCatalog = (connection: OpenCode2Server.OpenCode2Connection) =>
      catalogWatch.follow(
        connection.url,
        connection.events,
        loadOpenCode2DirectoryCatalog(connection.client, machineDirectory(connection)),
      );
    // Locations whose scan T3 saw end on the current server; a scan is announced only once.
    let scans = { url: "", scanned: new Set<string>() };
    // Skills that appear after a location's scan, such as a new SKILL.md or an MCP server's skills,
    // are announced by another skill.updated.
    const skillRescans = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.addFinalizer(() => Queue.end(skillRescans));
    const skillUpdates = new Map<string, number>();
    // Locations T3 has listed, by the cwd the registry asked for.
    const listed = new Map<string, string>();
    const driverScope = yield* Effect.scope;
    // A configured server keeps one connection, so a dropped event stream is resubscribed on read.
    let following:
      | { readonly url: string; readonly subscribed: Deferred.Deferred<void> }
      | undefined;
    const followScans = Effect.fn("OpenCodeDriver.followScans")(function* (
      connection: OpenCode2Server.OpenCode2Connection,
    ) {
      if (following?.url === connection.url) return yield* Deferred.await(following.subscribed);
      const current = { url: connection.url, subscribed: yield* Deferred.make<void>() };
      following = current;
      const stopFollowing = Effect.sync(() => {
        if (following === current) following = undefined;
      }).pipe(Effect.andThen(Deferred.succeed(current.subscribed, undefined)));
      // Resubscribing to the same server keeps the scans it already announced.
      if (scans.url !== connection.url) scans = { url: connection.url, scanned: new Set() };
      const { scanned } = scans;
      const noteSkillUpdate = (event: {
        readonly type: string;
        readonly location?: { readonly directory?: string } | undefined;
      }) => {
        const directory = event.location?.directory;
        // The skill.updated that ends a scan is covered by the read that waits for that scan.
        if (
          event.type !== "skill.updated" ||
          directory === undefined ||
          !(scanned.has(directory) || listed.has(directory))
        ) {
          return Effect.void;
        }
        skillUpdates.set(directory, (skillUpdates.get(directory) ?? 0) + 1);
        const cwd = listed.get(directory);
        return cwd === undefined ? Effect.void : Queue.offer(skillRescans, cwd);
      };
      // Subscribe before the caller reads: OpenCode sends no events from before a subscription.
      const scope = yield* Scope.fork(driverScope);
      const release = stopFollowing.pipe(Effect.andThen(Scope.close(scope, Exit.void)));
      const events = yield* connection.events.pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.option,
        Effect.onInterrupt(() => release),
      );
      if (events._tag === "None") return yield* release;
      yield* Deferred.succeed(current.subscribed, undefined);
      yield* Effect.forkIn(
        followOpenCode2Scans(events.value.pipe(Stream.tap(noteSkillUpdate)), (directory) =>
          Effect.sync(() => scanned.add(directory)),
        ).pipe(Effect.ensuring(release)),
        driverScope,
      );
    });
    // A session or text generation can start the server too, and reads no catalog when it does.
    yield* Stream.runForEach(openCode2Server.connections, (connection) =>
      followScans(connection).pipe(Effect.andThen(followMachineCatalog(connection))),
    ).pipe(Effect.forkScoped);
    const loadOpenCode2Models = yield* makeOpenCode2ModelLoader(
      openCode2Server.withConnection((connection) =>
        followMachineCatalog(connection).pipe(
          Effect.andThen(loadOpenCode2Catalog(connection.client, machineDirectory(connection))),
        ),
      ),
      processEnv,
    );
    const listOpenCode2Workspace = (cwd: string) =>
      openCode2Server.withConnection((connection) =>
        Effect.gen(function* () {
          const { client, events, url } = connection;
          const [, stream] = yield* Effect.all(
            [followScans(connection), events.pipe(Effect.option)],
            {
              concurrency: "unbounded",
            },
          );
          // OpenCode names a location by its resolved path (no trailing slash or `..`).
          const directory = pathService.resolve(cwd);
          const location = { directory };
          if (scans.url !== url) scans = { url, scanned: new Set() };
          const { scanned: seen } = scans;
          const scanned = yield* Deferred.make<void>();
          if (stream._tag === "Some") {
            yield* followOpenCode2Scans(stream.value, (scannedDirectory) =>
              scannedDirectory === directory
                ? Deferred.succeed(scanned, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ).pipe(Effect.forkScoped);
          }
          const wasListed = listed.has(directory);
          let skillUpdatesBeforeRead = 0;
          const workspace = yield* loadOpenCode2Workspace(
            Effect.sync(() => {
              skillUpdatesBeforeRead = skillUpdates.get(directory) ?? 0;
            }).pipe(
              Effect.andThen(
                Effect.all(
                  {
                    skills: client.skill.list({ location }).pipe(Effect.map((list) => list.data)),
                    commands: client.command
                      .list({ location })
                      .pipe(Effect.map((list) => list.data)),
                  },
                  { concurrency: "unbounded" },
                ),
              ),
            ),
            Deferred.await(scanned),
            // Without events no scan can be awaited, so trust the first read as before.
            stream._tag === "None" || seen.has(directory),
            processEnv,
          );
          // A location loaded before T3 watched never announces its scan; wait for it only once.
          seen.add(directory);
          listed.set(directory, cwd);
          // The listener rescans a listed location itself; a first read may miss what it announced.
          if (!wasListed && (skillUpdates.get(directory) ?? 0) !== skillUpdatesBeforeRead) {
            yield* Queue.offer(skillRescans, cwd);
          }
          return workspace;
        }).pipe(Effect.scoped),
      );
    const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
      Effect.provideService(OpenCode2Server.OpenCode2Server, openCode2Server),
    );

    // Reads OpenCode's auth.json and credential table for the Go key.
    const legacyUsageLimits = withUsageAccess(
      usageAccess,
      readOpenCodeGoUsageLimits({
        enabled: effectiveConfig.enabled,
        serverUrl: effectiveConfig.serverUrl,
        environment: processEnv,
      }),
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(Digest.Digest, digest),
    );
    let unsupportedUsageVersion: string | undefined;
    const checkUsageLimits = Effect.gen(function* () {
      if (!effectiveConfig.enabled) return yield* legacyUsageLimits;
      const runtime = yield* runtimeProbe.get;
      if (runtime.version === unsupportedUsageVersion) return yield* legacyUsageLimits;
      const limits = yield* openCode2Server.withConnection((connection) =>
        connection.usageLimits(machineDirectory(connection)),
      );
      if (limits === undefined) unsupportedUsageVersion = runtime.version;
      if (limits !== undefined && limits.unavailable?.reason !== "unsupported") return limits;
      // Without a Console workspace the server reports nothing, but a local Go key still has usage.
      const legacy = yield* legacyUsageLimits;
      if (limits?.credentialFingerprint && legacy.windows.length)
        workspaceUsage.set(legacy, limits);
      if (limits?.credentialFingerprint && legacy.needsUsageAccess)
        return { ...legacy, credentialFingerprint: limits.credentialFingerprint };
      return limits !== undefined && legacy.unavailable?.reason === "unsupported" ? limits : legacy;
    }).pipe(
      // Each inner stage (version probe, server startup/verify, usage HTTP reads) bounds itself,
      // so cold starts and T3CODE_OPENCODE_PROBE_TIMEOUT_MS overrides are not cut off at 10s.
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) => ({
          checkedAt: DateTime.formatIso(now),
          windows: [],
          unavailable: {
            reason: "probeFailed" as const,
            message: "OpenCode could not read workspace usage.",
          },
        })),
      ),
    );
    const checkProvider = Effect.all(
      {
        // A configured loopback server reports its running version. Probe the local
        // CLI separately so a completed npm update is not mistaken for a failure
        // while that independently managed server still runs the previous binary.
        installedVersion: effectiveConfig.enabled
          ? probeOpenCodeBinary(
              effectiveConfig.binaryPath,
              providerProbeEnvironment(processEnv),
            ).pipe(
              Effect.map((probed) => probed.version),
              Effect.orElseSucceed(() => undefined),
            )
          : Effect.void,
        provider: Effect.gen(function* () {
          const endpoint = effectiveConfig.enabled
            ? Option.getOrUndefined(yield* readRegistration.pipe(Effect.option))
            : undefined;
          return yield* checkOpenCodeProviderStatus(
            { ...effectiveConfig, serverUrl: endpoint?.url ?? "" },
            host.paths.cwd,
            runtimeProbe.refresh,
            loadOpenCode2Models,
            processEnv,
            host.compatibility,
          );
        }).pipe(
          Effect.annotateLogs({ providerInstanceId: instanceId }),
          Effect.annotateSpans({ providerInstanceId: instanceId }),
        ),
        usageLimits: checkUsageLimits,
      },
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map(({ provider, usageLimits, installedVersion }) => ({
        ...provider,
        nativeSessions: { canList: true, canLoad: true, canResume: true, canDelete: false },
        usageLimits,
        ...(installedVersion === undefined ? {} : { installedVersion }),
      })),
      Effect.map(stampIdentity),
      Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, openCodeRuntime),
    );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<OpenCodeSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      checkProviderOnSettingsChange: () => false,
      // A failed or still-loading catalog must recover without a manual
      // refresh. Healthy instances need no recurring server starts.
      refreshOnInterval: (snapshot) =>
        snapshot.enabled &&
        snapshot.installed &&
        snapshot.status !== "ready" &&
        snapshot.auth.status === "unknown",
      initialSnapshot: (settings) =>
        makePendingOpenCodeProvider(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      checkUsageLimits,
      recoverUsageOnInterval: true,
      // Starts no OpenCode 2 server only to reread limits: they refresh while a session keeps
      // one up, and whenever the Usage page asks.
      refreshUsageOnInterval: Effect.gen(function* () {
        const runtime = yield* runtimeProbe.lastSuccess;
        const server =
          Option.isSome(runtime) &&
          runtime.value.generation === "v2" &&
          runtime.value.version !== unsupportedUsageVersion;
        if (server && !(yield* openCode2Server.isRunning)) return undefined;
        return yield* checkUsageLimits;
      }),
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: Effect.fn("enrichSnapshot")(function ({
        settings,
        snapshot,
        publishSnapshot,
        signalEnriched,
      }) {
        let enriched = snapshot;
        let catalog: ReadonlyArray<OpenCode2Model> | undefined;
        let advisoryReady = false;
        // Each publication replaces the whole snapshot, so both sources publish their combination.
        const publishing = Semaphore.makeUnsafe(1);
        const publish = publishing.withPermit(
          Effect.suspend(() =>
            publishSnapshot(
              catalog === undefined
                ? enriched
                : withOpenCode2Catalog(enriched, effectiveConfig, catalog),
            ),
          ),
        );
        return Effect.all(
          [
            resolveMaintenance().pipe(
              Effect.flatMap((maintenanceCapabilities) =>
                enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
                  enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
                }),
              ),
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
              Effect.flatMap((enrichedSnapshot) => {
                enriched = enrichedSnapshot;
                advisoryReady = true;
                return publish;
              }),
              Effect.onExit((exit) =>
                Exit.hasInterrupts(exit)
                  ? Effect.void
                  : Effect.suspend(() => {
                      const shouldPublishCatalog = !advisoryReady && catalog !== undefined;
                      advisoryReady = true;
                      return shouldPublishCatalog
                        ? publish.pipe(Effect.andThen(signalEnriched))
                        : signalEnriched;
                    }),
              ),
            ),
            Stream.runForEach(catalogWatch.changes, (listed) => {
              catalog = listed;
              return advisoryReady ? publish : Effect.void;
            }),
          ],
          { concurrency: "unbounded", discard: true },
        );
      }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build OpenCode snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      sharedNativeSessions: {
        listSessions: Effect.fn("OpenCode.listSharedSessions")(function* ({ cwd, cursor }) {
          const listed = yield* Effect.gen(function* () {
            const decodedCursor =
              cursor === undefined ? undefined : yield* decodeSessionsCursor(cursor);
            const page = yield* openCode2Server.withConnection(({ client }) =>
              client.session.list({
                directory: AbsolutePath.make(cwd),
                parentID: null,
                limit: 100,
                ...(decodedCursor === undefined ? {} : { cursor: decodedCursor }),
              }),
            );
            const nextCursor =
              page.cursor.next === undefined ? null : yield* encodeSessionsCursor(page.cursor.next);
            return { ...page, nextCursor };
          }).pipe(
            Effect.scoped,
            Effect.timeout("8 seconds"),
            Effect.mapError(
              (cause) =>
                new AcpRegistryOperationError({
                  reason: "session_list_failed",
                  message: "Could not list sessions from the native OpenCode service.",
                  cause,
                }),
            ),
          );
          return {
            sessions: listed.data.map((entry) => ({
              sessionId: entry.id,
              cwd: entry.location.directory,
              additionalDirectories: [],
              title: entry.title ?? null,
              updatedAt: DateTime.formatIso(entry.time.updated),
              importedThreadId: null,
            })),
            nextCursor: listed.nextCursor,
            canLoad: true,
            canResume: true,
            canDelete: false,
          };
        }),
      },
      snapshotForCwd: (cwd) =>
        !enabled
          ? snapshot.getSnapshot
          : Effect.all(
              [
                snapshot.getSnapshot,
                // A project's opencode.jsonc can define its own providers.
                openCode2Server
                  .withConnection(({ client, events, url }) => {
                    const read = loadOpenCode2DirectoryCatalog(client, cwd);
                    return readSettledOpenCode2Catalog(read, processEnv).pipe(
                      Effect.tap((settled) =>
                        catalogWatch.follow(url, events, read, {
                          cwd,
                          ...Option.match(settled, {
                            onNone: () => ({}),
                            onSome: (catalog) => ({ settled: catalog }),
                          }),
                        }),
                      ),
                    );
                  })
                  .pipe(
                    Effect.orElseSucceed(() => Option.none<ReadonlyArray<OpenCode2Model>>()),
                    Effect.map(
                      Option.map((catalog) => openCode2ProviderModels(effectiveConfig, catalog)),
                    ),
                  ),
                listOpenCode2Workspace(cwd).pipe(
                  // Leaves room for the reads around the scan wait, which uses the same override.
                  Effect.timeout(2 * resolveProviderProbeTimeoutMs("opencode", 10_000, processEnv)),
                  Effect.mapError(
                    (cause) =>
                      new ProviderDriverError({
                        driver: DRIVER_KIND,
                        instanceId,
                        detail: `Failed to list OpenCode commands and skills for '${cwd}'`,
                        cause,
                      }),
                  ),
                ),
              ],
              { concurrency: "unbounded" },
            ).pipe(
              Effect.map(([machineSnapshot, cwdModels, { skills, commands }]) => ({
                ...machineSnapshot,
                ...workspaceModelsFor(machineSnapshot.models, cwdModels),
                skills: openCode2SkillsToServerProviderSkills(skills),
                slashCommands: openCode2CommandsToServerProviderSlashCommands(commands),
                // A finished scan lists at least the built-ins. None means it
                // timed out, so the registry decides from the provider's health.
                slashCommandsPending: commands.length > 0 ? false : undefined,
              })),
            ),
      listsWorkspaceModels: true,
      workspaceRescans: Stream.merge(catalogWatch.rescans, Stream.fromQueue(skillRescans)),
      invalidateCaches: openCode2Server.forget,
      beforeUpdate: openCode2Server.closeIdle,
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
