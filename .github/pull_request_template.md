## What changes

<!-- One short paragraph: the defect or gap, and the behaviour after this PR. -->

## Why

<!-- The evidence that motivated the change: a failing test, a docs claim with nothing
     behind it, or an on-chain result. Reference the issue if there is one. -->

## How it is proven

<!-- Paste the real output of the commands below. Do not summarise them. -->

- [ ] `npm ci`
- [ ] `npm run typecheck`
- [ ] `npm run lint`
- [ ] `npm test` (state the test count)
- [ ] `npm run build`

## Proof checklist

- [ ] A failing test was written first (bug fixes) and is shown passing now
- [ ] Docs updated where behaviour changed (README, ARCHITECTURE, SECURITY)
- [ ] `docs/claims-audit.md` rows updated if any claim changed
- [ ] Append-only dated entry added to `CHANGELOG.md`
- [ ] No secret key, seed phrase, or token appears in this PR
