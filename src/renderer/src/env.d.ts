import type { QawbApi } from '../../preload';

declare global {
  interface Window {
    qawb: QawbApi;
  }
}
export {};
