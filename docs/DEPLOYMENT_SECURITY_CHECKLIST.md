# Deployment security checklist (firm IT)

Work through this list when installing Invoice Parser and review it every quarter.

## Server

- [ ] Windows Server 2019/2022 or Windows 10/11 Pro (64-bit), fully patched, with automatic security updates.
- [ ] Recommended for 5–15 concurrent users: 8+ CPU cores, 16 GB RAM, SSD. OCR is CPU-bound; set
      `IP_WORKERS` in `service.env` to about half the physical cores.
- [ ] BitLocker (or equivalent) on the system and data drives.
- [ ] The server is not directly reachable from the Internet. RDP is reached through a VPN or RD Gateway, with
      Network Level Authentication and account lockout enabled.
- [ ] Each staff member has their own Windows account. No shared logins.
- [ ] Antivirus excludes nothing from Invoice Parser except, if scanning slows OCR noticeably,
      `%ProgramData%\InvoiceParser\data\cache`.

## Invoice Parser

- [ ] Installed with the signed installer. Check the publisher shown by Windows (Off Manual).
- [ ] After install, the firewall group "Invoice Parser" shows two outbound **Block** rules (API, worker) and
      one **Allow** rule (license agent, TCP 443): `Get-NetFirewallRule -Group "Invoice Parser"`.
- [ ] `%ProgramData%\InvoiceParser\data` and `config` are not readable by ordinary users
      (`icacls %ProgramData%\InvoiceParser\data`).
- [ ] The first Firm Admin is created immediately after install, with a strong password and two-step sign-in
      (TOTP) turned on. Recovery codes are stored offline.
- [ ] Every user who can approve or export has TOTP turned on.
- [ ] Roles follow least privilege: most staff are Standard User; Reviewers approve and export; one or two
      Firm Admins.
- [ ] Leavers are deactivated the same day (deactivation ends their sessions).
- [ ] If PostgreSQL is used, it listens on 127.0.0.1 only, uses a dedicated database user with a long random
      password (kept only in `service.env`), and is patched.

## Backups

- [ ] Automatic backups are on (default: daily, 14 kept) in `data\backups`.
- [ ] Backups are **copied off the server** (another disk or a NAS) at least weekly, onto encrypted storage.
      Backups contain the local encryption key, so anyone holding a backup can read its data.
- [ ] A restore is tested on a spare machine every quarter
      (`invoice-parser-admin backup verify <file>`, then a test restore).

## Monitoring

- [ ] The audit log integrity check (Audit page → Verify) is run monthly; the result is recorded.
- [ ] Service logs in `%ProgramData%\InvoiceParser\logs` are reviewed after any incident.
- [ ] The Licence page shows a recent successful renewal check (or offline mode is intended).

## Incident response

1. Disconnect the server from the network. Data stays usable locally.
2. Preserve logs and the latest backup.
3. Run the audit integrity check. Export the audit log.
4. Contact Off Manual support. Never send invoice files; support never needs them.
