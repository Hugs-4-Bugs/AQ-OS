# Mailbox Warmup Provider Evaluation (NEW-02, issue #226)

Status: **NO provider approved — no authorized contract exists; warmup is NOT operational.**

- No warmup provider has been engaged.
- No provider credentials exist (none are stored anywhere in the product).
- No warmup email has been sent, and none can be sent today: every code path that would perform a
  warmup exchange refuses honestly (`WarmupNotAuthorizedError`, see `ACTIVATION_BLOCKER` in
  `src/lib/email/warmup/warmup-provider-registry.ts`).
- The lifecycle machinery in `src/lib/email/warmup/warmup-lifecycle-service.ts` records lifecycle
  state only (statuses, ramp stages, volume caps, counters). The states `warming` and `active`
  mean "the workspace intends to warm this mailbox" — **no warmup email is sent in any state**.

## Evaluated candidate classes

Two candidate classes were evaluated from public knowledge only. Neither is an integration:
describing a class is not a claim that any vendor was contacted, that any account exists, or that
any request is ever issued by AcquisitionOS.

### 1. `warmup-inbox-saas` — dedicated warmup-exchange SaaS

Vendors that operate networks of dedicated warmup inboxes that exchange messages with each other
to build a sending reputation for a mailbox.

- Capabilities observed in the class: ramp control, monitoring dashboards, pause/resume.
- Typical shape: per-mailbox subscription; the vendor's inboxes send/receive/reply among
  themselves to simulate engagement.

### 2. `managed-smtp-warmup` — warmup bundled with a managed SMTP provider

Warmup/reputation-building programs offered by managed SMTP sending providers, where the same
provider that relays production mail also offers a warmup program.

- Capabilities observed in the class: ramp control, pause/resume; monitoring is not supported
  uniformly across such programs.
- Typical shape: an add-on to an existing sending contract, sharing credentials and billing with
  the production relay.

## Evaluation criteria

Every candidate must be scored against all six criteria before any owner decision:

| Criterion | Question |
| --- | --- |
| Exchange authenticity | Are the counterparties real, independent mailboxes? Is reply behavior plausible rather than mechanical? |
| Deliverability-research ethics | Does the method align with published deliverability research and platform policies rather than gaming filters? |
| Volume caps | Can the provider enforce AcquisitionOS daily volume caps (the disclosed default schedule below) and hard-stop at them? |
| Monitoring | Which delivery/reputation signals are exposed, at what fidelity, and are they attributable per mailbox? |
| Data handling | What message content and metadata does the provider store, for how long, and under which data-processing terms? |
| Cancellation | What happens to reputation and data when the service is cancelled mid-ramp? Is there a documented offboarding path? |

## Technical / policy / legal considerations

- **Technical.** An adapter must implement the `WarmupProviderAdapter` contract
  (`performWarmupExchange`) with enforced daily caps, pause/resume, and failure reporting that can
  drive the auto-pause rule (3 consecutive provider failures). Credentials must be provisioned
  through the secrets manager — never in code, config files, or the database `config` JSON
  (which is restricted to non-secret settings).
- **Policy.** Warmup messages are still messages: the content the network sends must be approved
  policy, not arbitrary. The warmup-message policy must state what is sent, to whom, and how
  recipients can never be real prospects.
- **Legal.** Warmup exchanges may impede or misrepresent sender reputation signals; counsel must
  sign off on the warmup-message policy and on the provider contract's data-processing terms
  before any authorization.

## Activation requirements (the four gates)

A provider can only reach `authorized` status when ALL of the following exist. `authorizeProvider`
in the lifecycle service refuses honestly until then, and records the refusal:

1. Owner-approved provider selection after the documented evaluation (this document).
2. A signed provider contract covering the warmup exchange.
3. Provider credentials provisioned through the secrets manager.
4. Legal sign-off on warmup-message policy.

`authorizeProvider` ALWAYS refuses today because none of the four gates can be satisfied — the
service cannot verify a contract that does not exist. The function exists so the gate is real
code, not a comment.

## Disclosed default ramp schedule (pending owner approval)

| Stage | Daily volume cap |
| --- | --- |
| 1 | 5 |
| 2 | 10 |
| 3 | 20 |
| 4 | 40 |

This schedule is a **disclosed default pending owner approval** — it is implemented as
`DEFAULT_RAMP_SCHEDULE` in `src/lib/email/warmup/warmup-lifecycle-service.ts` so the values are
visible, testable, and changeable in one place. Caps are lifecycle records only: they bound the
counters the service records; they do not cause any email to be sent while no provider is
authorized.

## Honest limitations

- **No deliverability guarantees are made or implied.** Warmup in general is an unstandardized,
  vendor-marketed practice. No warmup status in AcquisitionOS (`warming`, `active`, or any
  other) is a claim of improved inbox placement, sender reputation, or campaign outcomes. This
  is the same stance as the sender-domain authentication service: DNS visibility is not
  certification.
- **No scheduler in v1.** Daily counters (`sentToday`) reset only through `resetDailyCounters`,
  which no route wires today; no cron ships with v1.
- **No fake exchanges.** `performWarmupExchange` on every registered adapter throws
  `WarmupNotAuthorizedError`. The compiler enforces it (`Promise<never>`): no implementation can
  return a fabricated "sent" result.
