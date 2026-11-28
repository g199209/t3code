import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import type { AndroidChatGroupItem } from "./android-chat-groups";

export function AndroidChatGroupRow({
  item,
  pane,
  onToggle,
}: {
  readonly item: AndroidChatGroupItem;
  readonly pane: "screen" | "sidebar";
  readonly onToggle: (item: AndroidChatGroupItem) => void;
}) {
  const iconTint =
    pane === "sidebar" ? "accent-drawer-foreground-muted" : "accent-foreground-muted";
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={item.label}
      accessibilityState={{ expanded: item.expanded, disabled: item.disabled }}
      disabled={item.disabled}
      className="mt-2 min-h-12 flex-row items-center gap-2 rounded-lg px-3"
      onPress={() => onToggle(item)}
    >
      <SymbolView
        name={item.expanded ? "chevron.down" : "chevron.right"}
        size={12}
        tintColorClassName={iconTint}
      />
      <SymbolView name="folder" size={16} tintColorClassName={iconTint} />
      <Text
        numberOfLines={1}
        className={cn(
          "flex-1 text-sm font-t3-semibold",
          pane === "sidebar" ? "text-drawer-foreground" : "text-foreground",
        )}
      >
        {item.label}
      </Text>
    </RowPressable>
  );
}
