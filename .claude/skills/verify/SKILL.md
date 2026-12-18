---
name: verify
description: Run targeted local verification for homebridge-toyota changes before committing.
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
