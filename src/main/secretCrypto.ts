// Electron safeStorage adapter for SecretStore (C-07): async API only (the sync calls are deprecated
// in Electron 45). Keychain on macOS, DPAPI on Windows. Linux `basic_text` would store secrets with a
// hard-coded key, so it counts as unavailable.
import { safeStorage } from 'electron';
import type { SecretCrypto } from './core/secrets/secretStore';

export const safeStorageCrypto: SecretCrypto = {
  isAvailable: async () => {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
    return !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text');
  },
  encrypt: (plain) => safeStorage.encryptStringAsync(plain),
  decrypt: async (blob) => {
    const r = await safeStorage.decryptStringAsync(blob);
    return { value: r.result, shouldReEncrypt: r.shouldReEncrypt };
  },
};
