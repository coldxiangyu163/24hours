/// <reference types="vite/client" />

export interface TwentyFourHoursBridge {
  getDaemonUrl(): string;
  platform: string;
  versions: {
    electron: string;
    chrome: string;
    node: string;
  };
}

declare global {
  interface Window {
    twentyFourHours?: TwentyFourHoursBridge;
  }
}
