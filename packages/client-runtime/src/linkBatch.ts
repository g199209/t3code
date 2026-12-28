import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type PeerLinkCreateInput,
  type PeerLinkFailureKind,
  type PeerLinkSummary,
  peerLinkFailureKind,
} from "@t3tools/contracts/peerLink";
import * as Result from "effect/Result";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { LinkableMachine } from "./linkRequest.ts";

/** Pairings a batch opens at once, so a fleet is not signed in to all at the same moment. */
const LINK_BATCH_CONCURRENCY = 4;

/**
 * Why a machine is ineligible for batch linking.
 */
export type LinkBatchBlock =
  | "links_unknown"
  | "linked"
  | "not_connected"
  | "no_access"
  | "no_address";

/** Whether the linking environment's own links are known yet. */
export type LinkListState = "loading" | "failed" | "loaded";

export const linkListState = (query: {
  readonly data: unknown;
  readonly error: unknown;
}): LinkListState => (query.data !== null ? "loaded" : query.error !== null ? "failed" : "loading");

export interface LinkBatchCandidate {
  readonly machine: LinkableMachine;
  readonly blocked: LinkBatchBlock | null;
}

/**
 * `writable` holds the machines where this client can manage access.
 * Until `links` has loaded, no machine's `linked` is known, and linking one that is
 * already linked would replace its working token, so none is offered.
 */
export const linkBatchCandidates = (
  machines: ReadonlyArray<LinkableMachine>,
  writable: ReadonlySet<EnvironmentId>,
  links: LinkListState,
  allPairs = false,
): ReadonlyArray<LinkBatchCandidate> =>
  machines.map((machine) => ({
    machine,
    blocked:
      links !== "loaded"
        ? "links_unknown"
        : machine.linked && !allPairs
          ? "linked"
          : !machine.connected
            ? "not_connected"
            : !writable.has(machine.environmentId)
              ? "no_access"
              : machine.urls.length === 0
                ? "no_address"
                : null,
  }));

export const linkBatchBlockLabel = (blocked: LinkBatchBlock, resolve: M = mSource): string => {
  switch (blocked) {
    case "links_unknown":
      return resolve(msg("Not known yet whether it is linked"));
    case "linked":
      return resolve(msg("Already linked"));
    case "not_connected":
      return resolve(msg("This app is not connected to it"));
    case "no_access":
      return resolve(msg("Your session there cannot manage access"));
    case "no_address":
      return resolve(msg("No address another machine can reach"));
  }
};

/** Start with all eligible machines only when the user has not already chosen a subset. */
export function batchSelection(
  machines: ReadonlyArray<LinkableMachine>,
  writable: ReadonlySet<EnvironmentId>,
  lists: LinkListState,
  selected: ReadonlySet<EnvironmentId>,
  allPairs: boolean,
) {
  return new Set(
    linkBatchCandidates(machines, writable, lists, allPairs).flatMap(({ machine, blocked }) =>
      blocked === null && (selected.has(machine.environmentId) || (allPairs && selected.size === 0))
        ? [machine.environmentId]
        : [],
    ),
  );
}

/** Why the link back, from the linked machine to the linking one, is not offered. */
export type LinkBackBlock =
  | "target_links_off"
  | "target_no_access"
  | "source_no_access"
  | "source_no_address";

/**
 * `hidden`: the user would not expect it, so nothing is shown. `blocked`: both machines are
 * the user's own connected environments, so one line says what is in the way.
 */
export type LinkBackOffer =
  | { readonly kind: "offered" }
  | { readonly kind: "blocked"; readonly reason: LinkBackBlock }
  | { readonly kind: "hidden" };

/**
 * Whether linking `source` to `target` can also link `target` back with no pasted code. The
 * reverse is an ordinary link made on the target, at an address the client knows for the source.
 */
export const linkBackOffer = (input: {
  /** Null for a machine the client has not saved, such as a typed address. */
  readonly target: {
    readonly connected: boolean;
    /** Linked environments is supported and switched on there. */
    readonly offersLinks: boolean;
    /** The client's session there may create links: `access:write`. */
    readonly writable: boolean;
    /** Its own links: null until they are known. */
    readonly links: ReadonlyArray<Pick<PeerLinkSummary, "environmentId" | "status">> | null;
  } | null;
  readonly source: {
    readonly environmentId: EnvironmentId;
    readonly connected: boolean;
    /** The client can manage access on the source: `access:write`. */
    readonly writable: boolean;
    readonly urls: ReadonlyArray<string>;
  };
}): LinkBackOffer => {
  const { target, source } = input;
  if (target === null || !target.connected || !source.connected) return { kind: "hidden" };
  if (!target.offersLinks) return { kind: "blocked", reason: "target_links_off" };
  if (!target.writable) return { kind: "blocked", reason: "target_no_access" };
  // Already linked back: nothing is in the way, so no source blocker either.
  if (
    target.links?.some(
      (link) => link.environmentId === source.environmentId && link.status !== "expired",
    )
  ) {
    return { kind: "hidden" };
  }
  if (!source.writable) return { kind: "blocked", reason: "source_no_access" };
  if (source.urls.length === 0) return { kind: "blocked", reason: "source_no_address" };
  // Unknown: offering it could replace a working token.
  if (target.links === null) return { kind: "hidden" };
  return { kind: "offered" };
};

export const linkBackBlockLabel = (
  blocked: LinkBackBlock,
  names: { readonly source: string; readonly target: string },
  resolve: M = mSource,
): string => {
  switch (blocked) {
    case "target_links_off":
      return resolve(
        msg`${{ target: names.target }} cannot link back: Linked environments is off there.`,
      );
    case "target_no_access":
      return resolve(
        msg`${{ target: names.target }} cannot link back: your session there cannot create links.`,
      );
    case "source_no_access":
      return resolve(
        msg`${{ target: names.target }} cannot link back: your session on ${{ source: names.source }} cannot manage access.`,
      );
    case "source_no_address":
      return resolve(
        msg`${{ target: names.target }} cannot link back: this app has no address for ${{ source: names.source }} it can reach.`,
      );
  }
};

export type LinkBatchFailure = PeerLinkFailureKind | "no_code";

export type LinkAttemptOutcome =
  | { readonly kind: "linked" }
  | { readonly kind: "failed"; readonly failure: LinkBatchFailure; readonly detail: string | null };

/** `back` is set when the link back was asked for: it never changes how the link itself went. */
export type LinkBatchOutcome =
  | { readonly kind: "linked"; readonly back?: LinkAttemptOutcome }
  | { readonly kind: "failed"; readonly failure: LinkBatchFailure; readonly detail: string | null };

export const linkBatchFailureLabel = (failure: LinkBatchFailure, resolve: M = mSource): string => {
  switch (failure) {
    case "unreachable":
      return resolve(msg("Unreachable"));
    case "code_refused":
      return resolve(msg("Link was refused"));
    case "wrong_environment":
      return resolve(msg("Another environment answered"));
    case "no_code":
      return resolve(msg("Could not authorize the link"));
    case "other":
      return resolve(msg("Could not link"));
  }
};

/**
 * Only the linking environment's own error passes its message through:
 * anything else may carry the request, and with it the pairing code.
 */
const linkFailure = (failure: unknown): LinkAttemptOutcome & { readonly kind: "failed" } => {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "PeerLinkError" &&
    "reason" in failure &&
    "message" in failure &&
    typeof failure.message === "string"
  ) {
    const error = failure as unknown as Parameters<typeof peerLinkFailureKind>[0];
    return { kind: "failed", failure: peerLinkFailureKind(error), detail: failure.message };
  }
  return { kind: "failed", failure: "other", detail: null };
};

type BatchMachine = Pick<LinkableMachine, "environmentId" | "label" | "urls">;

type MintPairingCode = (
  environmentId: EnvironmentId,
  access: AuthMcpClientAccess,
) => Promise<Result.Result<string, unknown>>;

/**
 * Links to a known machine at its saved addresses.
 */
export async function linkKnownMachine(input: {
  readonly machine: BatchMachine;
  readonly access: AuthMcpClientAccess;
  readonly mint?: MintPairingCode | undefined;
  readonly link: (input: PeerLinkCreateInput) => Promise<Result.Result<unknown, unknown>>;
}): Promise<LinkAttemptOutcome> {
  const { machine } = input;
  const [url, ...alternateUrls] = machine.urls;
  if (url === undefined) return { kind: "failed", failure: "unreachable", detail: null };
  try {
    const minted = await input.mint?.(machine.environmentId, input.access);
    if (minted !== undefined && Result.isFailure(minted)) {
      return { kind: "failed", failure: "no_code", detail: null };
    }
    const linked = await input.link({
      url,
      ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
      expectedEnvironmentId: machine.environmentId,
      expectedLabel: machine.label,
      ...(minted === undefined ? {} : { pairingCode: minted.success }),
      access: input.access,
    });
    return Result.isSuccess(linked) ? { kind: "linked" } : linkFailure(linked.failure);
  } catch {
    return { kind: "failed", failure: "other", detail: null };
  }
}

/** Fill only missing directions. Each selected row owns its outgoing links and the link to it from the primary. */
export async function linkEveryPair(input: {
  readonly source: BatchMachine;
  readonly machines: ReadonlyArray<BatchMachine>;
  readonly access: AuthMcpClientAccess;
  readonly mint: MintPairingCode;
  readonly existing: (id: EnvironmentId) => Promise<ReadonlySet<EnvironmentId> | null>;
  readonly link: (
    source: EnvironmentId,
    input: PeerLinkCreateInput,
  ) => Promise<Result.Result<unknown, unknown>>;
  readonly refresh: (id: EnvironmentId) => void;
}) {
  const group = [input.source, ...input.machines];
  const outcomes = new Map<EnvironmentId, LinkBatchOutcome>();
  const changed = new Set<EnvironmentId>();
  const queue = [...group];
  const worker = async () => {
    for (let source = queue.shift(); source !== undefined; source = queue.shift()) {
      const id = source.environmentId;
      const known = await input.existing(id).catch(() => null);
      for (const machine of group) {
        if (machine.environmentId === id || known?.has(machine.environmentId)) continue;
        const row = id === input.source.environmentId ? machine.environmentId : id;
        const outcome: LinkAttemptOutcome =
          known === null
            ? { kind: "failed", failure: "other", detail: null }
            : await linkKnownMachine({
                machine,
                access: input.access,
                mint: input.mint,
                link: (payload) => input.link(id, { ...payload, keepExisting: true }),
              });
        if (outcome.kind === "linked") changed.add(id);
        else if (!outcomes.has(row))
          outcomes.set(row, {
            ...outcome,
            detail:
              source.label + " → " + machine.label + (outcome.detail ? " · " + outcome.detail : ""),
          });
      }
    }
  };
  await Promise.all(Array.from({ length: LINK_BATCH_CONCURRENCY }, worker));
  for (const id of changed) input.refresh(id);
  for (const machine of input.machines)
    if (!outcomes.has(machine.environmentId))
      outcomes.set(machine.environmentId, { kind: "linked", back: { kind: "linked" } });
  return outcomes;
}

/**
 * Links each machine independently, with bounded concurrency.
 */
export async function runLinkBatch(input: {
  readonly machines: ReadonlyArray<BatchMachine>;
  readonly access: AuthMcpClientAccess;
  readonly mint?: MintPairingCode;
  readonly link: (input: PeerLinkCreateInput) => Promise<Result.Result<unknown, unknown>>;
  /**
   * Also links each of `targets` back to `source` once its own link is made. `link` creates
   * the link on that machine. A failure here is reported beside the link it follows.
   */
  readonly back?: {
    readonly source: BatchMachine;
    readonly targets: ReadonlySet<EnvironmentId>;
    readonly link: (
      environmentId: EnvironmentId,
      input: PeerLinkCreateInput,
    ) => Promise<Result.Result<unknown, unknown>>;
  };
  /** Called once, at the end: listing probes every linked machine, so `link` must not refresh. */
  readonly refreshLinks: () => void;
  readonly onOutcome?: (environmentId: EnvironmentId, outcome: LinkBatchOutcome) => void;
}): Promise<ReadonlyMap<EnvironmentId, LinkBatchOutcome>> {
  const outcomes = new Map<EnvironmentId, LinkBatchOutcome>();
  const { access, mint, back } = input;
  const linkOne = async (machine: BatchMachine): Promise<LinkBatchOutcome> => {
    const outcome = await linkKnownMachine({ machine, access, mint, link: input.link });
    if (outcome.kind !== "linked" || !back?.targets.has(machine.environmentId)) return outcome;
    return {
      kind: "linked",
      back: await linkKnownMachine({
        machine: back.source,
        access,
        mint,
        link: (create) => back.link(machine.environmentId, create),
      }),
    };
  };
  const queue = [...input.machines];
  const worker = async () => {
    for (let machine = queue.shift(); machine !== undefined; machine = queue.shift()) {
      const outcome = await linkOne(machine);
      outcomes.set(machine.environmentId, outcome);
      input.onOutcome?.(machine.environmentId, outcome);
    }
  };
  await Promise.all(Array.from({ length: LINK_BATCH_CONCURRENCY }, worker));
  if ([...outcomes.values()].some((outcome) => outcome.kind === "linked")) input.refreshLinks();
  return outcomes;
}

/** How a batch went, and the machines a retry would run again. */
export const linkBatchSummary = (outcomes: ReadonlyMap<EnvironmentId, LinkBatchOutcome>) => {
  const failed = [...outcomes].flatMap(([environmentId, outcome]) =>
    outcome.kind === "failed" ? [environmentId] : [],
  );
  return { linked: outcomes.size - failed.length, failed };
};
