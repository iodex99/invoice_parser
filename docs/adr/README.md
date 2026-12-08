# Architecture decision records

- [0001: Process documents only on the firm's server](0001-local-only-processing.md)
- [0002: RapidOCR (ONNX) with an English primary model and a multilingual fallback](0002-ocr-engine.md)
- [0003: Every extracted value carries evidence; corrections never overwrite](0003-evidence-first-extraction.md)
- [0004: Write exports into the firm's own Tally templates, verified](0004-populate-supplied-templates.md)
- [0005: SQLite for development and single PCs, PostgreSQL for multi-user servers](0005-sqlite-dev-postgres-prod.md)
- [0006: Offline Ed25519 licences; read-only on lapse](0006-offline-signed-licences.md)
- [0007: A separate license-agent process is the only network client](0007-isolated-license-agent.md)
- [0008: Desktop renderer never holds credentials](0008-desktop-token-isolation.md)
- [0009: Phone capture over the office network, with a QR code per session](0009-phone-capture-on-the-office-network.md)
