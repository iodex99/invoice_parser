# Release checklist (Off Manual)

A tag `vX.Y.Z` builds the installer and creates a **draft** GitHub release with `InvoiceParser-X.Y.Z.zip`, the file
sent to firms (setup, *READ ME FIRST*, checksum, notices). The draft's notes list what still stops it from being sent.
Every change to the app ends with such a build. Raise the version in `services/*/pyproject.toml` and `__init__.py`
(licensing, local-api) and `apps/desktop/package.json` first. A person publishes it only after every
box below is checked.

## One-time prerequisites (owner decisions / credentials)

- [ ] **Production licence signing key.** Generate the Ed25519 keypair offline (`apps/superadmin/scripts/gen-signing-key.mjs`).
      Store the private key only in the control plane's secret store. Add the public key (with
      `"test": false`) to `services/licensing/src/license_agent/keyring.json`. Until this is done, shipped
      builds accept no licences and stay read-only.
- [ ] **Code-signing certificate** (Authenticode, ideally EV). Store it as `SIGN_PFX_BASE64` /
      `SIGN_PFX_PASSWORD` repository secrets. Unsigned installers must not reach customers. *Install update* in
      the app refuses an installer whose signature is not valid, and one signed by a different certificate
      subject than the installed version's `invoice-parser-api.exe`. Keep the subject (Off Manual's name) when the
      certificate is renewed; if it ever changes, firms must run the new installer by hand once.
- [ ] **Licence server URL** as the `LICENSE_SERVER_URL` secret (HTTPS).
- [ ] **EULA text** replaces the placeholder in `installer/windows/EULA.txt`.
- [ ] Razorpay **live** keys are configured only after written authorisation from the business owner
      (`ALLOW_LIVE_PAYMENTS=true`).

## Every release

- [ ] CI is green on the tagged commit (lint, strict types, tests on Linux and Windows, OCR tests, pip-audit,
      licence policy, pnpm audit).
- [ ] `CHANGELOG.md` has an entry for the version.
- [ ] The draft release contains the installer, `SHA256SUMS.txt`, both SBOMs and `THIRD_PARTY_NOTICES.md`.
- [ ] The installer and the server executables are Authenticode-signed (`Get-AuthenticodeSignature` → Valid),
      with the same certificate subject as the previous release (*Install update* requires both).
- [ ] The build was not tested with, and the release notes do not tell firms to use, `/ALLOWUNSIGNEDUPDATES`.
- [ ] The `smoke-test` job of the Windows build passed: silent install, services running under virtual
      accounts, `/api/health`, API bound to loopback only, outbound-block firewall rules, data ACLs, upgrade in
      place, silent uninstall keeping firm data (`installer/windows/smoke-test.ps1`; can also be run on a VM).
      It also checks: `/LICENSEKEY=` queues an activation the license agent reads, and the key is in no setting,
      log or registry value; the `\InvoiceParser\ApplyUpdate` task (SYSTEM, no triggers, runnable but not
      changeable by the API's account) exists after install and upgrade and is gone after uninstall;
      `IP_APP_VERSION` in `service.env` and `/api/health` match the installer version; an upgrade keeps the
      settings; `/ALLOWUNSIGNEDUPDATES`; and *Install update* end to end (the task installs a verified installer).
      `installer/windows/tests/test-apply-update.ps1` tests `apply-update.ps1` and `queue-activation.ps1` without
      installing anything (no elevation needed).
      On failure it prints the install transcript, the service logs and the API's start-up output. To re-test an
      installer that was already built (for example after changing the test), run the *Installer smoke test*
      workflow with that build's run id.
      It does not sign in, process invoices or check Tally: the next items stay manual.
- [ ] Clean install on a fresh Windows VM: services start, desktop app signs in, a sample invoice goes through
      upload → review → export.
- [ ] Upgrade from the previous release on a VM with data: pre-upgrade backup created, migrations applied,
      data intact, then `rollback.ps1` returns to the previous version successfully.
- [ ] *Install update* from the previous release on a VM: register the build on the `beta` channel, let the
      license agent download it, click *Install update* as a Firm Admin **with the app open in a second Windows
      session too** (RDP), and confirm: the progress bar moves through its steps; the app restarts by itself as the
      new version; the second session shows *Invoice Parser was updated* and *Restart now* opens the new version;
      only the new and the previous `app-<version>` folders remain; the app reports the new
      version and `logs\apply-update.log` ends with `installed`.
- [ ] **Tally import check (manual):** import the generated sample package into a scratch TallyPrime company
      and confirm vouchers, ledgers, GST and totals. Record the TallyPrime version used. Never claim Tally
      import verification without doing this.
- [ ] Network check on the VM: only `invoice-parser-license-agent.exe` makes outbound connections.
- [ ] Register the release in the control plane: artifact URL, SHA-256 and size; channel `beta` first, then
      `stable`.
- [ ] Publish the GitHub release.

## Rollback of a bad release

Mark the release as rolled back in the control plane. The signed manifest then advertises `rollback_to`, and
firms run `rollback.ps1` (or reinstall the previous installer, which keeps data).
