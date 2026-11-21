import { contextBridge } from 'electron';
import { DEFAULT_DAEMON_URL } from '@24hours/shared';

const bridge = {
  getDaemonUrl(): string {
    return process.env.TWENTYFOUR_DAEMON_URL || DEFAULT_DAEMON_URL;
  },
  platform: process.platform,
  versions: {
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node ?? '',
  },
};

contextBridge.exposeInMainWorld('twentyFourHours', bridge);
