import { msg, useGT } from "gt-react";
import { CopyIcon } from "lucide-react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { Button } from "~/components/ui/button";

export function CopyLanConnectionAddress({ url }: { readonly url: string }) {
  const gt = useGT();
  const { copyToClipboard } = useCopyToClipboard<void>({
    target: {
      target: "address",
      unavailableMessage: msg("Clipboard API is unavailable while copying the address."),
      failureMessage: msg("Failed to copy the address."),
    },
  });
  return (
    <Button size="xs" variant="ghost-muted" type="button" onClick={() => copyToClipboard(url)}>
      <CopyIcon aria-hidden className="size-3" />
      {gt("Copy address")}
    </Button>
  );
}
