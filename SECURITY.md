# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 0.x (current) | ✅ |

## Reporting a vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Please report security issues via [GitHub Security Advisories](https://github.com/obalogunolabimpeoluwakanyinsol-ai/soroban-ttl-guardian/security/advisories/new). This keeps the report confidential until a fix is ready.

Include:
- A description of the vulnerability
- Steps to reproduce
- The potential impact
- Any suggested fix

You will receive acknowledgment within 48 hours. We aim for a fix and coordinated disclosure within 90 days.

## Sensitive data in config

The guardian uses a Stellar secret key to sign fee-payer transactions. Protect it accordingly:

- Do not commit config files to version control (`config.json` is git-ignored)
- Provide the secret through the `TTL_GUARDIAN_FEE_PAYER_SECRET` environment variable,
  which wins over the config-file value. Use your platform's secret manager
  (e.g. Kubernetes Secrets, GitHub Actions secrets, Vault) to inject it at runtime
  without putting it in a file on disk.
- If you do put the secret in the config file, keep its permissions strict
  (`chmod 600`) and keep the file out of any shared or backed-up location you do not
  control.
- The fee-payer account should hold only enough XLM to cover extension fees, not your
  main operational funds

## Scope for security reports

In scope:
- Credential or secret leakage via log output
- Logic errors that cause the guardian to silently skip extensions it should make
- Logic errors that cause the guardian to extend entries it should not

Out of scope:
- Issues in the Stellar RPC endpoint or the Soroban network itself
- Fee-payer account being compromised by the operator's own mishandling of the secret key
