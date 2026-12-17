import type { UpdateRelease, UpdatesInfo } from '@invoice-parser/shared-types';
import { describe, expect, it } from 'vitest';
import {
  applyView,
  authenticodeText,
  compareVersions,
  elapsedText,
  formatDateIST,
  formatDateTimeIST,
  installProgress,
  licenceEndText,
  licenceFromFileText,
  serverNewerThanApp,
  updatesUntilText,
  updateView,
} from './updates';

function release(over: Partial<UpdateRelease> = {}): UpdateRelease {
  return {
    version: '0.3.0',
    notes: 'Fixes.',
    released_at: '2027-01-10T06:00:00+00:00',
    min_supported_version: '0.1.0',
    rollback_to: null,
    newer: true,
    must_update: false,
    included: true,
    updates_until: null,
    downloaded: true,
    file: '0.3.0-InvoiceParser-Setup.exe',
    size: 123,
    sha256: 'a'.repeat(64),
    sha256_verified: true,
    authenticode: 'valid',
    ...over,
  };
}

function info(over: Partial<UpdatesInfo> = {}): UpdatesInfo {
  return {
    current_version: '0.2.0',
    update: release(),
    update_required: null,
    last_check_at: null,
    last_error: null,
    apply: null,
    apply_request: null,
    ...over,
  };
}

describe('dates in India time', () => {
  it('shows the Indian calendar day, whatever the PC time zone', () => {
    // 18:30 UTC on 31 March is midnight on 1 April in India
    expect(formatDateIST('2027-03-31T18:30:00Z')).toBe('01-04-2027');
    expect(formatDateIST('2027-03-31T18:29:00+00:00')).toBe('31-03-2027');
    expect(formatDateTimeIST('2027-03-31T12:00:00Z')).toBe('31-03-2027 17:30');
    expect(formatDateIST(null)).toBe('—');
    expect(formatDateIST('not a date')).toBe('not a date');
  });
});

describe('licence term', () => {
  it('says No end date for a licence without one', () => {
    expect(licenceEndText(null, true)).toBe('No end date');
    expect(licenceEndText(null, false)).toBe('—');
    expect(licenceEndText('2027-03-31T18:30:00Z', true)).toBe('01-04-2027');
  });
  it('names the end of the updates period', () => {
    expect(updatesUntilText('2027-03-31T00:00:00Z')).toBe('Updates included until 31-03-2027');
    expect(updatesUntilText(null)).toBeNull();
    expect(updatesUntilText(undefined)).toBeNull();
  });
});

describe('update view', () => {
  it('offers to install a downloaded, verified, included update', () => {
    const v = updateView(info());
    expect(v).toMatchObject({ available: '0.3.0', required: false, notIncluded: false, downloaded: true, canInstall: true });
  });
  it('is quiet when up to date or never checked', () => {
    expect(updateView(info({ update: release({ newer: false }) }))).toMatchObject({ available: null, canInstall: false });
    expect(updateView(info({ update: null }))).toMatchObject({ available: null, canInstall: false, required: false });
    expect(updateView(null).available).toBeNull();
  });
  it('does not offer a release the licence does not include', () => {
    const v = updateView(info({ update: release({ included: false, downloaded: false, file: null }) }));
    expect(v.notIncluded).toBe(true);
    expect(v.canInstall).toBe(false);
  });
  it('waits for the download', () => {
    expect(updateView(info({ update: release({ downloaded: false }) })).canInstall).toBe(false);
  });
  it('marks a required update, from the release or from a refused renewal', () => {
    expect(updateView(info({ update: release({ must_update: true }) })).required).toBe(true);
    const v = updateView(info({ update_required: { min_supported_version: '0.3.0' } }));
    expect(v.required).toBe(true);
    expect(v.requiredText).toContain('oldest supported: 0.3.0');
    expect(updateView(info()).requiredText).toBeNull();
  });
  it('does not offer a second install while one is running', () => {
    const v = updateView(info({ apply: { version: '0.3.0', status: 'running', message: null, finished_at: null } }));
    expect(v.apply?.running).toBe(true);
    expect(v.canInstall).toBe(false);
  });  it('does not offer an installer the server would refuse, and says why', () => {
    const blocked = { code: 'update_signature_invalid', message: 'The installer\'s signature is not valid. Ask Off Manual.' };
    const v = updateView(info({ install_blocked: blocked }));
    expect(v.canInstall).toBe(false);
    expect(v.blockedText).toBe(blocked.message);
    expect(updateView(info({ install_blocked: null })).blockedText).toBeNull();
    // nothing downloaded or nothing newer: no reason to mention the signature
    expect(updateView(info({ install_blocked: blocked, update: release({ newer: false }) })).blockedText).toBeNull();
  });
  it('recommends going back only on a server that runs the withdrawn release', () => {
    const withdrawn = release({ version: '0.3.0', newer: false, rollback_to: '0.3.0' });
    expect(updateView(info({ current_version: '0.4.0', update: withdrawn })).rollbackTo).toBe('0.3.0');
    expect(updateView(info({ current_version: '0.2.0', update: release({ rollback_to: '0.3.0' }) })).rollbackTo).toBeNull();
    expect(updateView(info({ current_version: '0.3.0', update: withdrawn })).rollbackTo).toBeNull();
  });
});

describe('versions', () => {
  it('compares numerically, ignoring pre-release and build tags', () => {
    expect(compareVersions('0.10.0', '0.9.1')).toBe(1);
    expect(compareVersions('0.2.0', '0.2.0')).toBe(0);
    expect(compareVersions('0.2', '0.2.1')).toBe(-1);
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBe(0);
  });
});

describe('apply status', () => {
  it('reads the task report', () => {
    expect(applyView(null)).toBeNull();
    expect(applyView({ version: '0.3.0', status: 'running', message: 'Taking a backup.', finished_at: null })).toEqual({
      tone: 'info',
      text: 'Installing version 0.3.0. Taking a backup.',
      running: true,
    });
    expect(
      applyView({ version: '0.3.0', status: 'installed', message: null, finished_at: '2027-01-10T06:00:00Z' })?.text,
    ).toBe('Installed version 0.3.0 on 10-01-2027 11:30.');
    const failed = applyView({ version: '0.3.0', status: 'failed', message: 'Signature check failed.', finished_at: null });
    expect(failed?.tone).toBe('error');
    expect(failed?.text).toBe('Installing version 0.3.0 failed. Signature check failed.');
  });
  it('describes the signature check', () => {
    expect(authenticodeText('valid')?.tone).toBe('success');
    expect(authenticodeText('invalid')?.tone).toBe('error');
    expect(authenticodeText(null)).toBeNull();
    expect(authenticodeText('constructor')?.text).toBe('constructor');
  });
});

describe('licence file', () => {
  it('takes the token from the file text', () => {
    const tok = `IPL1.${'a'.repeat(40)}.${'b'.repeat(40)}`;
    expect(licenceFromFileText(`\uFEFF${tok}\r\n`)).toEqual({ token: tok });
  });
  it('explains files that are not licences', () => {
    expect(licenceFromFileText('  \n')).toEqual({ error: 'The file is empty.' });
    expect(licenceFromFileText('IPM1.abc.def')).toHaveProperty('error');
    expect(licenceFromFileText('hello world, this is a text file')).toHaveProperty('error');
    expect(licenceFromFileText(`IPL1.${'x'.repeat(70_000)}`)).toHaveProperty('error');
  });
});

describe('installProgress', () => {
  const run = (step: 'checking' | 'installing' | null, version = '0.4.0') =>
    ({ version, status: 'running', step, message: null, finished_at: null }) as const;

  it('follows the steps the update task reports', () => {
    expect(installProgress('0.4.0', null, true)).toMatchObject({ step: 0, phase: 'working' });
    expect(installProgress('0.4.0', run('checking'), true)).toMatchObject({ step: 0, phase: 'working' });
    expect(installProgress('0.4.0', run('installing'), true)).toMatchObject({ step: 1, phase: 'working' });
  });

  it('reads an unanswered check as the services restarting, not as an error', () => {
    const p = installProgress('0.4.0', run('installing'), false);
    expect(p).toMatchObject({ step: 1, phase: 'working' });
    expect(p.text).toMatch(/unavailable for a few minutes/);
  });

  it('ends installed or failed, with the task’s own message', () => {
    const done = { version: '0.4.0', status: 'installed', step: null, message: 'Version 0.4.0 was installed.', finished_at: 'x' } as const;
    expect(installProgress('0.4.0', done, true)).toMatchObject({ step: 2, phase: 'installed' });
    const bad = { version: '0.4.0', status: 'failed', step: null, message: 'The update file does not have a valid Authenticode signature.', finished_at: 'x' } as const;
    expect(installProgress('0.4.0', bad, true)).toEqual({ step: 0, phase: 'failed', text: bad.message });
    expect(installProgress('0.4.0', { ...bad, message: null }, true).text).toBe('The update was not installed.');
  });

  it('ignores a report about another version', () => {
    const other = { version: '0.3.9', status: 'installed', step: null, message: null, finished_at: 'x' } as const;
    expect(installProgress('0.4.0', other, true)).toMatchObject({ step: 0, phase: 'working' });
  });
});

describe('elapsedText', () => {
  it('reads as minutes and seconds', () => {
    expect(elapsedText(5_400)).toBe('5 s');
    expect(elapsedText(245_000)).toBe('4 min 05 s');
  });
});

describe('serverNewerThanApp', () => {
  const app = { version: '0.3.0', packaged: true };
  it('names the server’s version when the server was updated after the app opened', () => {
    expect(serverNewerThanApp(app, '0.4.0')).toBe('0.4.0');
    expect(serverNewerThanApp(app, '0.3.0')).toBeNull();
    expect(serverNewerThanApp(app, '0.2.9')).toBeNull();
  });
  it('says nothing for a development build or an unexpected answer', () => {
    expect(serverNewerThanApp({ version: '0.2.0', packaged: false }, '0.4.0')).toBeNull();
    expect(serverNewerThanApp(null, '0.4.0')).toBeNull();
    expect(serverNewerThanApp(app, '../1.0.0')).toBeNull();
    expect(serverNewerThanApp(app, undefined)).toBeNull();
  });
});
