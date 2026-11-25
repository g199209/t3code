import { SHOW_UPSTREAM_SERVICES } from "@t3tools/shared/forkFeatures";
import { createFileRoute, redirect } from "@tanstack/react-router";

import { GuestPage } from "../components/guest/GuestPage";

export const Route = createFileRoute("/guest")({
  beforeLoad: () => {
    if (!SHOW_UPSTREAM_SERVICES) throw redirect({ to: "/", replace: true });
  },
  component: GuestPage,
});
