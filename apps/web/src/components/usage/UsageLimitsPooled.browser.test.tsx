import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
} from "~/providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";
const now = Date.parse("2026-01-01T00:00:00.000Z");

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

function claude(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${instanceId}@example.com` },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt,
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(
        screen.getByText(
          "T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex CLI subscription login to see limits here.",
        ),
      )
      .toBeVisible();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

describe("UsageLimitsPooled Option-B environment filter", () => {
  it("shows fresher reading from peer environment for shared account, suppresses probeFailed, and hides unselected-only accounts", async () => {
    const deskId = EnvironmentId.make("desk");
    const wslId = EnvironmentId.make("wsl");

    function antigravityProvider(
      instanceId: string,
      displayName: string,
      email: string,
      usageLimits: ServerProvider["usageLimits"],
    ): ServerProvider {
      return {
        ...managedChatGpt(instanceId, displayName),
        driver: ProviderDriverKind.make("antigravity"),
        auth: { status: "authenticated", email },
        usageLimits,
      };
    }

    const presentations = new Map([
      [
        deskId,
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              antigravityProvider("agy-desk", "Antigravity-Desk", "shared@example.com", {
                checkedAt: "2026-10-25T16:00:00.000Z",
                windows: [],
                unavailable: { reason: "probeFailed" },
              }),
            ],
          },
        },
      ],
      [
        wslId,
        {
          entry: { target: { label: "WSL" } },
          serverConfig: {
            providers: [
              antigravityProvider("agy-wsl", "Antigravity-WSL", "shared@example.com", {
                checkedAt: "2026-10-25T16:05:00.000Z",
                windows: [
                  {
                    id: "gemini-5h",
                    kind: "session",
                    label: "Gemini 5-hour",
                    usedPercent: 13,
                    windowDurationMins: 300,
                    resetsAt: "2026-10-25T20:00:00.000Z",
                  },
                ],
              }),
              antigravityProvider("agy-wsl-only", "Antigravity-Only-WSL", "wslonly@example.com", {
                checkedAt: "2026-10-25T16:05:00.000Z",
                windows: [
                  {
                    id: "gemini-5h",
                    kind: "session",
                    label: "Gemini 5-hour",
                    usedPercent: 80,
                    windowDurationMins: 300,
                    resetsAt: "2026-10-25T20:00:00.000Z",
                  },
                ],
              }),
            ],
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled
        presentations={presentations}
        selectedEnvironmentIds={new Set([deskId])}
        now={Date.parse("2026-10-25T16:10:00Z")}
      />,
    );

    // Shared account's fresher reading from WSL (87% remaining) is shown.
    await expect.element(screen.getByText("87%", { exact: true }).first()).toBeVisible();
    // Duplicate probeFailed notice from Desk is suppressed when WSL already shows usable data.
    await expect.element(screen.getByText(/Could not read/)).not.toBeInTheDocument();
    // Account existing only on unselected WSL (20% remaining) is excluded.
    await expect.element(screen.getByText(/20%/)).not.toBeInTheDocument();
  });
});

it.each([
  ["default account resets first", "2026-01-03T00:00:00.000Z", "2026-01-07T00:00:00.000Z"],
  ["second account resets first", "2026-01-07T00:00:00.000Z", "2026-01-03T00:00:00.000Z"],
])("popover badges match the model picker when the %s", async (_, defaultReset, secondReset) => {
  const providers = [
    claude("claudeAgent", 88, defaultReset),
    claude("claudeAgent_2", 0, secondReset),
  ];
  const entries = deriveProviderInstanceEntries(providers);
  const [defaultBadge, secondBadge] = entries.map((entry) =>
    resolveProviderInstanceInitials(entry, entries),
  );
  expect(defaultBadge).not.toBe(secondBadge);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={now}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  const popoverBadge = async (segment: RegExp, left: string) => {
    await screen.getByRole("button", { name: segment }).first().hover();
    // The outgoing segment's panel stays mounted while the shared popover moves.
    const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
    await expect.poll(() => panel()?.textContent).toContain(left);
    return panel()?.querySelector("[aria-hidden]:not(svg)")?.textContent;
  };
  expect({
    default: await popoverBadge(/12% left/, "12%"),
    second: await popoverBadge(/100% left/, "100%"),
  }).toEqual({ default: defaultBadge, second: secondBadge });
});
