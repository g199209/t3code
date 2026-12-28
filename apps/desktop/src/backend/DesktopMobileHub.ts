// oxlint-disable effecttsgo/node-builtin-import -- Local LAN endpoint owned by Electron.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import type { DesktopMobileHubCommand, DesktopMobileHubStatus } from "@t3tools/contracts/ipc";
import type { MobileSessionRequest } from "@t3tools/contracts/environmentHttp";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts/environment";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { MobileSessionResult } from "@t3tools/contracts/environmentHttp";
import {
  HUB_PATH,
  HUB_PREFIX,
  MOBILE_HUB_PORT,
  HubEnvelope,
  HubId,
  HubKey,
  HubRequest,
  openHubMessage,
  sealHubMessage,
  type HubGrant,
  type HubReply,
} from "@t3tools/shared/mobileHub";
import * as Schema from "effect/Schema";

const Device = Schema.Struct({
  id: HubId,
  key: Schema.NullOr(HubKey),
  thumbprint: HubKey,
  name: Schema.String,
  grants: Schema.Array(EnvironmentId),
});
export type Device = typeof Device.Type;
export const decodeDevices = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Device)));
const decodeEnvelope = Schema.decodeUnknownSync(HubEnvelope);
const decodeRequest = Schema.decodeUnknownSync(HubRequest);
const decodeSession = Schema.decodeUnknownSync(MobileSessionResult);

export interface HubTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly port: number;
  readonly session: (request: MobileSessionRequest) => Promise<MobileSessionResult>;
}

// Only call a Desktop-owned local connection. Never send the Desktop's credential
// to an address provided by a phone, or through a redirect.
export function localSession(origin: URL, bearer: string, wsl = false): HubTarget["session"] {
  return async (request) => {
    if (!bearer || (!wsl && !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)))
      throw new Error("Local session unavailable");
    // oxlint-disable-next-line effecttsgo/global-fetch -- Node HTTP bridge, outside the Effect runtime. Reject redirects on this local POST.
    const response = await fetch(new URL("/api/auth/mobile-session", origin), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        "Content-Type": "application/json",
        Authorization: "Bearer " + bearer,
      },
      body: JSON.stringify(request),
    });
    if (!response.ok) throw new Error("Mobile session request refused");
    return decodeSession(await response.json());
  };
}

interface HubOptions {
  readonly now: () => number;
  readonly load: () => Promise<readonly Device[]>;
  readonly save: (devices: readonly Device[]) => Promise<void>;
  readonly targets: () => Promise<readonly HubTarget[]>;
  readonly removed?: () => readonly EnvironmentId[];
}

export function createHub(options: HubOptions) {
  let devices: readonly Device[] | undefined;
  let invite: { id: string; secret: string; expires: number } | undefined;
  const seen = new Map<string, number>();
  // Serialize enrollment, grant replacement and revocation, including durable writes.
  let pending = Promise.resolve();
  const exclusive = <T>(run: (saved: readonly Device[]) => Promise<T>) => {
    const task = pending.then(async () => {
      devices ??= await options.load();
      return run(devices);
    });
    pending = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  };
  const save = async (next: readonly Device[]) => {
    await options.save(next);
    devices = next;
  };
  const drain = async (saved: readonly Device[]) => {
    if (!saved.some((d) => d.key === null)) return;
    const targets = await options.targets();
    const next: Device[] = [];
    let changed = false;
    for (const device of saved) {
      if (device.key !== null) {
        next.push(device);
        continue;
      }
      const remaining = await Promise.all(
        device.grants.map(async (environmentId) => {
          const target = targets.find((t) => t.environmentId === environmentId);
          if (!target) return environmentId;
          const result = await target
            .session({ environmentId, deviceId: device.id, action: { type: "revoke" } })
            .catch(() => null);
          return result?.type === "revoked" ? null : environmentId;
        }),
      );
      const grants = remaining.filter((id) => id !== null);
      if (grants.length !== device.grants.length || grants.length === 0) changed = true;
      if (grants.length > 0) next.push({ ...device, grants });
    }
    if (changed) await save(next);
  };
  const command = (host: string | undefined, input: DesktopMobileHubCommand) =>
    exclusive(async (saved): Promise<DesktopMobileHubStatus> => {
      if (input.type === "invite" && host) {
        invite = {
          id: NodeCrypto.randomBytes(16).toString("hex"),
          secret: NodeCrypto.randomBytes(32).toString("base64url"),
          expires: options.now() + 300000,
        };
      }
      if (input.type === "cancel" && input.id === invite?.id) invite = undefined;
      if (input.type === "revoke") {
        const next = saved.map((d) => (d.id === input.id ? { ...d, key: null } : d));
        await save(next);
        await drain(next);
      }
      if (!host || (invite && invite.expires <= options.now())) invite = undefined;
      return {
        available: host !== undefined,
        ...(invite && host
          ? {
              invite: {
                id: invite.id,
                expires: invite.expires,
                url: `http://${host}:${MOBILE_HUB_PORT}/#token=${HUB_PREFIX}${invite.id}.${invite.secret}`,
              },
            }
          : {}),
        devices: (devices ?? saved).map((d) => ({
          id: d.id,
          name: d.name,
          revoking: d.key === null,
          count: d.grants.length,
        })),
      };
    });
  const handle = (packet: HubEnvelope) =>
    exclusive(async (saved) => {
      const now = options.now();
      const ticket = invite?.id === packet.id && invite.expires > now ? invite : undefined;
      const device = saved.find((d) => d.id === packet.id);
      const key = ticket?.secret ?? device?.key;
      if (!key) throw new Error("Unpaired device");
      const request = decodeRequest(openHubMessage(packet, key));
      const reply = (key: string, data: HubReply) =>
        sealHubMessage(packet.id, key, NodeCrypto.randomBytes(24), data, packet.nonce);
      if (request.type === "enroll") {
        if (!ticket || device) throw new Error("Expired invitation");
        const replaced = saved.filter((d) => d.thumbprint === request.thumbprint).map((d) => d.id);
        await save([
          // Re-pairing the same key (for example after a LAN address change)
          // retires the prior grant, including any still-offline sessions.
          ...saved.map((d) => (d.thumbprint === request.thumbprint ? { ...d, key: null } : d)),
          {
            id: ticket.id,
            name: request.name,
            key: request.key,
            thumbprint: request.thumbprint,
            grants: [],
          },
        ]);
        invite = undefined;
        return reply(request.key, {
          type: "enrolled",
          grants: [],
          removed: [],
          ...(replaced.length > 0 ? { replaced } : {}),
        });
      }
      if (!device || Math.abs(now - request.time) > 120000 || seen.has(packet.nonce))
        throw new Error("Invalid sync");
      for (const [nonce, expiry] of seen) if (expiry < now) seen.delete(nonce);
      seen.set(packet.nonce, request.time + 120000);
      const known = new Set(request.known);
      const ports = new Map(request.ports?.map((p) => [p.environmentId, p.port]));
      const targets = (await options.targets()).filter(
        (t) =>
          !known.has(t.environmentId) ||
          (ports.has(t.environmentId) && ports.get(t.environmentId) !== t.port),
      );
      // Record the intent first: even a crashed or disconnected client can be revoked.
      const ids = [...new Set([...device.grants, ...targets.map((t) => t.environmentId)])];
      if (ids.length !== device.grants.length) {
        await save(saved.map((d) => (d === device ? { ...device, grants: ids } : d)));
      }
      const grants = await Promise.all(
        targets.map(async (target): Promise<HubGrant | null> => {
          const { environmentId, label, port } = target;
          const result = await target
            .session({
              environmentId,
              deviceId: device.id,
              action: { type: "issue", thumbprint: device.thumbprint, label: device.name },
            })
            .catch(() => null);
          if (result?.type !== "issued") return null;
          return { environmentId, label, port, token: result.token, expiresIn: result.expiresIn };
        }),
      );
      return reply(key, {
        type: "sync",
        grants: grants.filter((g) => g !== null),
        removed: (options.removed?.() ?? []).filter((id) => device.grants.includes(id)),
      });
    });
  return {
    command,
    handle,
    retry: () => exclusive(drain),
    active: () =>
      (invite !== undefined && invite.expires > options.now()) ||
      !!devices?.some((d) => d.key !== null),
  };
}

// The endpoint accepts only bounded, authenticated requests. No QR secret,
// session token or device key is placed in an HTTP URL or a log.
export async function listenHub(host: string, hub: ReturnType<typeof createHub>) {
  const server = NodeHttp.createServer(
    { requestTimeout: 10000, headersTimeout: 5000 },
    (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      const fail = () => {
        response.writeHead(403);
        response.end();
      };
      if (
        request.method !== "POST" ||
        request.url !== HUB_PATH ||
        request.headers.origin ||
        request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json"
      ) {
        fail();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      request.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 65536) request.destroy();
        else chunks.push(chunk);
      });
      request.on("error", () => response.destroy());
      request.once("end", () => {
        if (!request.complete) return;
        void Promise.resolve()
          .then(() => decodeEnvelope(JSON.parse(Buffer.concat(chunks).toString("utf8"))))
          .then(hub.handle)
          .then((data) => {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(JSON.stringify(data));
          })
          .catch(fail);
      });
    },
  );
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(MOBILE_HUB_PORT, host, () => resolve());
  });
  return {
    host,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
