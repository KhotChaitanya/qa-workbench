// C-12b: the packaged app's Electron fuses (design §3.6). A change to electron-builder.yml that
// weakens one of them fails here, so it cannot slip through review unnoticed.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const config = parse(readFileSync(path.join(__dirname, '../../../electron-builder.yml'), 'utf8')) as Record<string, unknown>;

describe('electron-builder fuses', () => {
  it('sets every hardening fuse from design §3.6', () => {
    expect(config['electronFuses']).toEqual({
      runAsNode: false, // ELECTRON_RUN_AS_NODE cannot turn the app into a plain Node runtime
      enableCookieEncryption: true,
      enableNodeOptionsEnvironmentVariable: false, // NODE_OPTIONS (e.g. --require) is ignored
      enableNodeCliInspectArguments: false, // --inspect / --inspect-brk are ignored
      enableEmbeddedAsarIntegrityValidation: true, // a modified app.asar refuses to load
      onlyLoadAppFromAsar: true, // no loose app folder next to the asar is loaded instead
      grantFileProtocolExtraPrivileges: false,
    });
  });

  it('packs the app into an asar (integrity validation needs it)', () => {
    expect(config['asar']).toBe(true);
  });

  it('signs macOS builds ad hoc (flipped fuses void the stock signature on Apple Silicon)', () => {
    expect((config['mac'] as Record<string, unknown>)['identity']).toBe('-');
  });
});
