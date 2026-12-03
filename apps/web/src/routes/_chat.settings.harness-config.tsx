import { createFileRoute } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { HarnessConfigSettings } from "../components/settings/HarnessConfigSettings";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

function SettingsHarnessConfigRoute() {
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt`Reconnect ${{ label: scope.label }} to manage MCP servers and skills.`
          : gt`Connect an environment to manage MCP servers and skills.`}
      </p>
    );
  }
  return <HarnessConfigSettings environmentId={environment.environmentId} />;
}

export const Route = createFileRoute("/_chat/settings/harness-config")({
  component: SettingsHarnessConfigRoute,
});
