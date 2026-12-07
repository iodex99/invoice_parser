/// <reference types="vite/client" />
import type { IpBridge } from '../../shared/ipc';

declare global {
  interface Window {
    /** The only bridge to the main process (see src/preload). Holds no secrets. */
    readonly ip: IpBridge;
  }
}

export {};
