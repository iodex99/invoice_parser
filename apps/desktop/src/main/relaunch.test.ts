import { win32 } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('node:path', async () => {
  const path = await vi.importActual<typeof import('node:path')>('node:path');
  return { ...path.win32, default: path.win32 };
});

const { isReleaseVersion, updatedAppPath } = await import('./relaunch');

const EXE = 'C:\\Program Files\\Off Manual\\Invoice Parser\\app-0.3.0\\Invoice Parser.exe';

describe('updatedAppPath', () => {
  it('is the new version’s folder next to this one', () => {
    expect(updatedAppPath(EXE, '0.4.0')).toBe(
      win32.join('C:\\Program Files\\Off Manual\\Invoice Parser', 'app-0.4.0', 'Invoice Parser.exe'),
    );
    expect(updatedAppPath(EXE, '1.0.0-beta.2')).toContain('app-1.0.0-beta.2');
  });

  it('refuses anything that is not a release version', () => {
    for (const v of ['..\\..\\evil', '0.4', 'v0.4.0', '0.4.0\\x', '0.4.0/..', '', null, 4, '0.4.0-..']) {
      expect(updatedAppPath(EXE, v)).toBeNull();
    }
    expect(isReleaseVersion('0.4.0+build.7')).toBe(true);
  });

  it('is null for a build that does not run from a versioned folder', () => {
    expect(updatedAppPath('C:\\dev\\node_modules\\electron\\dist\\electron.exe', '0.4.0')).toBeNull();
  });
});
