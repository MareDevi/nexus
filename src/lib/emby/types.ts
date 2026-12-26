export interface EmbyServerConfig {
  id: string;
  name: string;
  url: string;
  userId: string;
  credentialId?: string;
  username: string;
  version?: string;
  lastLatencyMs?: number;
}

export interface EmbyPublicSystemInfo {
  Id: string;
  ServerName: string;
  Version: string;
  LocalAddress?: string;
}

export interface EmbyAuthResponse {
  AccessToken: string;
  ServerId: string;
  User: {
    Id: string;
    Name: string;
  };
}

export interface EmbyLibraryView {
  Id: string;
  Name: string;
  CollectionType?: string;
  ChildCount?: number;
  ImageTags?: Record<string, string>;
}

export interface DiscoveredEmbyServer {
  id: string;
  name: string;
  address: string;
}

export interface EmbyPingResult {
  info: EmbyPublicSystemInfo;
  latencyMs: number;
}
