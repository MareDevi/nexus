import { mount, View } from "nsh";
import { FloatingNav } from "../../components/FloatingNav";
import { LibraryScreen } from "./LibraryScreen";
import { activeLibraryViews } from "../../lib/emby/store";
import { libraryItems, libraryTotalCount, pages, selectedLibraryId } from "../media/store";
import type { EmbyLibraryView } from "../../lib/emby/types";

const views: EmbyLibraryView[] = [
  { Id: "lib-movies", Name: "Movies Library", CollectionType: "movies" },
  { Id: "lib-shows", Name: "Shows Library", CollectionType: "tvshows" },
];
activeLibraryViews.set(views);
selectedLibraryId.set("lib-movies");
libraryItems.set([]);
libraryTotalCount.set(0);
pages.library.set({ cursor: null, status: "idle" });

mount(() => (
  <View class="flex-1 bg-background" style={{ flex: 1, position: "relative" }}>
    <FloatingNav
      route="library"
      overlay
      solidBackdrop
      scrolled
      showMusic
      serverName="Test Server"
      onNavigate={() => {}}
      onServerSwitched={() => {}}
      onAddServer={() => {}}
      onOpenSearch={() => {}}
    />
    <LibraryScreen
      mode="library"
      onOpenDetail={() => {}}
      onPlayItem={() => {}}
      restorePoster={() => undefined}
    />
  </View>
));
