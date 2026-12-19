---
name: verify
description: Run targeted local verification for homebridge-toyota changes. Use before committing, when asked to verify or check a change, or before handoff in homebridge-toyota (Homebridge plugin, Toyota auth and accessories).
---

# Verify homebridge-toyota

Run targeted checks for what changed before committing or handing off.

## Steps

1. Run the project checks:
   ```bash
   npm run typecheck
   npm run lint
   npm test
   npm run build
   ```
2. Confirm `dist/` builds cleanly and error/auth-failure tests pass.
3. Report the exact commands run, exit codes, and observed output.
