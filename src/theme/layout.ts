export const uiLayout = {
  settingsModal: {
    maxWidth: 880,
    maxHeightRatio: 0.85,
    minHeight: 520,
    maxHeight: 640,
    sidebarWidth: 184,
    padding: 20,
  },
  serverMenu: {
    width: 260,
    maxListHeight: 280,
    triggerMaxWidth: 180,
    offset: 8,
  },
  homeManagePopover: {
    width: 280,
    maxListHeight: 320,
    offset: 8,
  },
  diagnosticsLevelColor: {
    error: "#ef4444",
    warn: "#d99b16",
    recovered: "#10b981",
    info: "#92929e",
  },
  scrollThreshold: 24,
  playerBuffer: {
    trackHeight: 4,
    trackRadius: 99,
    trackBg: "rgba(255,255,255,0.16)",
    bufferBg: "rgba(255,255,255,0.44)",
    timeMinWidth: 58,
  },
} as const;
