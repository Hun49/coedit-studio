# CoEdit Skills Layout

- All active CoEdit core skills and audited permissive community skills live directly under `.agents/skills/<skill-name>/SKILL.md` (flat directories, zero symlinks for Windows compatibility).
- Provenance and SHA-256 lock metadata are recorded in `.agents/coedit-skills-lock.json` and `THIRD_PARTY_NOTICES.md`.
- Optional unbundled `skills.sh` recommendations are listed in `skills/external-catalog.json` and can be discovered/installed locally via `find-skills`.
