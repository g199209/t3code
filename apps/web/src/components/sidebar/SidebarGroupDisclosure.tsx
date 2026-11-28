import { ChevronDownIcon, FolderIcon, MonitorIcon } from "lucide-react";
import { useGT } from "gt-react";
import { cn } from "~/lib/utils";

export function SidebarGroupDisclosure(props: {
  readonly id: string;
  readonly parentRow?: string;
  readonly level: "environment" | "project" | "settled";
  readonly label: string;
  readonly count?: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const label =
    props.count === undefined
      ? props.label
      : gt("{label} ({count})", { label: props.label, count: props.count });
  return (
    <li
      className={cn(
        "list-none",
        props.level === "environment" ? "mt-2" : props.level === "project" ? "ms-3" : "ms-6",
      )}
    >
      <button
        type="button"
        data-sidebar-row={props.id}
        data-sidebar-parent={props.parentRow}
        aria-expanded={props.expanded}
        onClick={props.onToggle}
        className={cn(
          "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-sm font-medium outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.level === "settled" && "text-sidebar-muted-foreground",
        )}
      >
        {props.level === "environment" ? (
          <MonitorIcon aria-hidden className="size-4 shrink-0" />
        ) : props.level === "project" ? (
          <FolderIcon aria-hidden className="size-4 shrink-0" />
        ) : null}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground",
            !props.expanded && "-rotate-90",
          )}
        />
      </button>
    </li>
  );
}
