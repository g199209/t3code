import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MobileSessionRequest } from "@t3tools/contracts/environmentHttp";
import {
  HubEnvelope,
  HubReply,
  openHubMessage,
  readHubInvite,
  sealHubMessage,
} from "@t3tools/shared/mobileHub";
import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { createHub, type HubTarget } from "./DesktopMobileHub.ts";

const decodeReply = Schema.decodeUnknownSync(HubReply);

type Saved = Awaited<ReturnType<Parameters<typeof createHub>[0]["load"]>>;
const phoneKey = "A".repeat(43);
const thumbprint = "B".repeat(43);
const host = "192.168.1.2";
const enroll = (url: string) => {
  const invite = readHubInvite(url)!;
  return sealHubMessage(invite.id, invite.key, new Uint8Array(24), {
    type: "enroll",
    key: phoneKey,
    thumbprint,
    name: "iOS",
  });
};
const read = (packet: HubEnvelope, nonce: string) =>
  decodeReply(openHubMessage(packet, phoneKey, nonce));
it("spends an invitation once, provisions online targets and finishes offline revocations after a restart", async () => {
  let saved: Saved = [];
  const requests: MobileSessionRequest[] = [];
  const target = (id: string, port: number): HubTarget => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    port,
    session: async (request) => {
      requests.push(request);
      return request.action.type === "revoke"
        ? { type: "revoked" }
        : { type: "issued", token: "phone-" + id, expiresIn: 3600 };
    },
  });
  const local = target("local", 3773),
    ssh = target("ssh", 3774);
  let online = [local];
  const open = () =>
    createHub({
      now: () => 1000,
      load: async () => saved,
      save: async (d) => {
        saved = d;
      },
      targets: async () => online,
    });
  const hub = open();
  const { invite } = await hub.command(host, { type: "invite" });
  const packet = enroll(invite!.url);
  const accepted = await hub.handle(packet);
  expect(read(accepted, packet.nonce).type).toBe("enrolled");
  await expect(hub.handle(packet)).rejects.toThrow();
  const sync = (n: number, known: EnvironmentId[] = []) =>
    sealHubMessage(packet.id, phoneKey, new Uint8Array(24).fill(n), {
      type: "sync",
      known,
      time: 1000,
    });
  const first = sync(1);
  await expect(hub.handle({ ...first, body: "AAAAAAAA" })).rejects.toThrow();
  const reply = await hub.handle(first);
  expect(JSON.stringify(reply)).not.toContain("phone-local");
  expect(read(reply, first.nonce).grants.map((g) => g.token)).toEqual(["phone-local"]);
  expect(() => read(reply, sync(2).nonce)).toThrow();
  await expect(hub.handle(first)).rejects.toThrow();
  online = [local, ssh];
  const second = sync(2, [local.environmentId]);
  expect(read(await hub.handle(second), second.nonce).grants.map((g) => g.token)).toEqual([
    "phone-ssh",
  ]);
  expect(requests.map((r) => r.action)).toEqual(
    [1, 2].map(() => ({ type: "issue", label: "iOS", thumbprint })),
  );
  online = [local];
  const revoking = await hub.command(host, { type: "revoke", id: packet.id });
  expect(revoking.devices[0]).toMatchObject({ revoking: true, count: 1 });
  await expect(hub.handle(sync(3))).rejects.toThrow();
  const restarted = open();
  online = [ssh];
  await restarted.retry();
  expect((await restarted.command(host, { type: "status" })).devices).toEqual([]);
  expect(requests.slice(2).map((r) => [r.environmentId, r.action.type])).toEqual([
    ["local", "revoke"],
    ["ssh", "revoke"],
  ]);
});
it("rejects expired and cancelled QR codes", async () => {
  let now = 1000;
  const hub = createHub({
    now: () => now,
    load: async () => [],
    save: async () => {},
    targets: async () => [],
  });
  const old = (await hub.command(host, { type: "invite" })).invite!;
  now += 300001;
  await expect(hub.handle(enroll(old.url))).rejects.toThrow();
  const next = (await hub.command(host, { type: "invite" })).invite!;
  await hub.command(host, { type: "cancel", id: next.id });
  await expect(hub.handle(enroll(next.url))).rejects.toThrow();
});

it("reports replaced device IDs when the same phone key re-enrolls", async () => {
  let saved: Saved = [];
  const hub = createHub({
    now: () => 1000,
    load: async () => saved,
    save: async (d) => {
      saved = d;
    },
    targets: async () => [],
  });
  const firstInvite = (await hub.command(host, { type: "invite" })).invite!;
  const firstPacket = enroll(firstInvite.url);
  const firstReply = read(await hub.handle(firstPacket), firstPacket.nonce);
  expect(firstReply.replaced).toBeUndefined();

  const secondInvite = (await hub.command("192.168.1.9", { type: "invite" })).invite!;
  const secondPacket = enroll(secondInvite.url);
  const secondReply = read(await hub.handle(secondPacket), secondPacket.nonce);
  expect(secondReply.replaced).toEqual([firstPacket.id]);
  expect(saved.find((d) => d.id === firstPacket.id)?.key).toBeNull();
  expect(saved.find((d) => d.id === secondPacket.id)?.key).toBe(phoneKey);
});
