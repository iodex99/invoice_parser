"""Administrative command line used by the installer and support runbooks (no network access).

invoice-parser-admin migrate            apply database migrations
invoice-parser-admin backup create|verify|restore ...
invoice-parser-admin installation-id    print the random installation id (for offline activation)
invoice-parser-admin check              verify bundled models and Tally templates
"""

import sys


def main() -> int:
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        return 2
    cmd, rest = args[0], args[1:]
    if cmd == "migrate":
        from local_api.config import get_settings
        from local_api.db import make_engine
        from local_api.migrate import current, upgrade

        s = get_settings()
        s.ensure_dirs()
        eng = make_engine(s.db_url)
        upgrade(eng)
        print(f"Database schema at revision {current(eng)}")
        return 0
    if cmd == "backup":
        from local_api.backup import main as backup_main

        return backup_main(rest)
    if cmd == "installation-id":
        from license_agent.licence import LicenseStore
        from local_api.config import get_settings

        print(LicenseStore(get_settings().data_dir).installation_id())
        return 0
    if cmd == "check":
        from invoice_engine.ocr import models_dir
        from tally_templates.registry import registry, template_spec, verify_template_file

        ok = True
        onnx = sorted(p.name for p in models_dir().glob("*.onnx"))
        print(f"OCR models: {onnx or 'MISSING'}")
        ok &= bool(onnx)
        for t in registry().get("templates", []):
            if not t.get("export_supported"):
                continue
            try:
                path = verify_template_file(template_spec(t["id"]))
                print(f"Template OK: {path.name}")
            except Exception as e:  # report every problem, then fail
                print(f"Template PROBLEM: {t['file']}: {e}")
                ok = False
        return 0 if ok else 1
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
