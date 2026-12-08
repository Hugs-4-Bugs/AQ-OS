# Security Policy

AcquisitionOS is proprietary software. Security reports must be handled privately and only by authorized people.

## Reporting a vulnerability

**Do not open a public issue or PR containing an exploitable vulnerability, exploit details, credentials, personal data, or sensitive infrastructure information.**

Use GitHub's Private Vulnerability Reporting / Security Advisories feature for this repository if enabled: [Report a vulnerability](https://github.com/Hugs-4-Bugs/AQ-OS/security/advisories/new). If private reporting is unavailable, contact the repository owner or a maintainer through a verified private channel and request a secure reporting route. Do not send secrets to an unverified contact.

Where safe, include the affected component/commit, impact and prerequisites, non-destructive reproduction steps, suggested mitigation, and a secure reply route.

Do not access, modify, exfiltrate, or retain another person's data. Do not conduct denial-of-service, social engineering, credential attacks, or production testing. Stop testing once the issue is demonstrated.

## Coordinated disclosure

Give maintainers a reasonable opportunity to acknowledge, investigate, and remediate before public disclosure. Do not publish reports, exploits, affected endpoints, or remediation details without written coordination. Maintainers assess severity, affected versions, mitigations, and disclosure timing; no fixed response SLA is promised. If a report is out of scope or not reproducible, maintainers will explain where practical.

## Contributor security requirements

Never commit credentials, private keys, tokens, production data, customer exports, or sensitive logs. Use approved sandbox providers and isolated test databases. Do not add telemetry, data exfiltration, hidden network calls, or privilege escalation. Follow [CONTRIBUTING.md](CONTRIBUTING.md) and the proprietary [LICENSE](LICENSE).

## Supported versions

Security fixes are evaluated against the actively maintained development line and releases identified by maintainers. Do not assume older versions receive updates; ask maintainers for current supported release status.
