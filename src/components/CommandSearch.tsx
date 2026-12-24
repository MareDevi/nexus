import { View } from "nsh";
import { Command, Dialog, DialogContent, type CommandItem } from "nsh-shadcn";
import { runGlobalSearch, searchResults } from "../features/media/store";

export interface CommandSearchProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectMedia: (itemId: string) => void;
  onOpenSettings: () => void;
  onOpenConnect: () => void;
}

export function CommandSearch(props: CommandSearchProps) {
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  function handleQueryChange(query: string) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void runGlobalSearch(query);
    }, 180);
  }

  const items = (): CommandItem[] => {
    const mediaItems: CommandItem[] = searchResults().map((item) => ({
      id: `media:${item.Id}`,
      label: item.ProductionYear ? `${item.Name} (${item.ProductionYear})` : item.Name,
      group: item.Type === "Series" ? "剧集" : item.Type === "Episode" ? "分集" : "电影",
    }));

    const actions: CommandItem[] = [
      {
        id: "action:settings",
        label: "打开应用设置（外观、播放与追踪平台）",
        icon: "settings",
        shortcut: "⌘,",
        group: "快捷操作",
      },
      {
        id: "action:connect",
        label: "切换或管理 Emby 服务器",
        icon: "cloud",
        group: "快捷操作",
      },
    ];

    return [...mediaItems, ...actions];
  };

  return (
    <Dialog open={props.open} onOpenChange={(e) => props.onOpenChange(e.open)}>
      <DialogContent class="p-0 overflow-hidden text-foreground sm:max-w-xl" showCloseButton={false}>
        <View style={{ width: "100%" }}>
          <Command
            items={items()}
            placeholder="搜索影片、剧集或输入快捷操作…"
            empty="未找到匹配的影片或操作"
            autoFocus
            onQueryChange={(e) => handleQueryChange(e.query)}
            onSelect={(e) => {
              props.onOpenChange(false);
              if (e.id === "action:settings") {
                props.onOpenSettings();
              } else if (e.id === "action:connect") {
                props.onOpenConnect();
              } else if (e.id.startsWith("media:")) {
                props.onSelectMedia(e.id.slice("media:".length));
              }
            }}
          />
        </View>
      </DialogContent>
    </Dialog>
  );
}
