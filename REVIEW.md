# Review instructions

Failure in this repo means broken Homebridge accessory registration, leaking Toyota credentials/tokens in logs, or TypeScript/lint regressions. Those are always Important.

- Every claim about behavior needs a file path and line number as evidence.
- If a bug is part of a pattern, name the pattern so every call site gets fixed.
- Verify token refresh and error paths never log plaintext credentials or leave accessories stuck unavailable.
- Skip `dist/`, lockfiles, and anything `npm test`, `npm run typecheck`, or `npm run lint` already checks.
- Style and naming are a Nit. Report five of those at most.
