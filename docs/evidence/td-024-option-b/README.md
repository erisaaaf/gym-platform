# TD-024 option B: isolated evaluation (evidence only)

Throwaway evaluation from 2026-11-21 (better-auth 1.7.27, Prisma 7.10.1, PostgreSQL 17).
Results are recorded in `docs/TECHNICAL_DECISIONS.md` (TD-024).

- `hashed-adapter.ts`: the evaluated wrapper.
- `option-b.ts`: the 33-check script, run as `tsx option-b.ts A` and `tsx option-b.ts B`.

These files are **not** part of the build, lint or test pipeline, and are not a substitute for
the repository tests. The production implementation lives in `apps/api`.
