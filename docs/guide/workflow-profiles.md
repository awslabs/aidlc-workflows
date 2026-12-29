# Workflow Profiles

AI-DLC does not force every task through the same lifecycle. It ships a set of
**workflow profiles** for common kinds of work: a full feature, a quick bugfix,
an infrastructure change, a lightweight Express run, and others.

The engine calls a workflow profile a **scope**. The two terms describe the same
choice from different perspectives:

- **Workflow profile** is the user-facing experience: what kind of work you are
  doing and how much ceremony it needs.
- **Scope** is the engine setting stored in `aidlc-state.md`: the exact stage
  route, depth, test strategy, review ceiling, and ceremony switches used for that workflow.

Choose a profile explicitly with `/aidlc <profile>` or describe the work and let
AI-DLC suggest one. The assistant reads what you describe and proposes the
profile that fits it, or offers the adaptive composer when none does; you
confirm the route before anything starts. An explicitly named profile is used
as you named it: with what to build after it, it starts and prints its stage
and gate counts; named alone, it first asks what the work is for.

## Quick chooser

| Workflow profile | Best for | Stages | Depth | Test strategy | Start with |
|------------------|----------|--------|-------|---------------|------------|
| **Classic** | V1-style ceremony through Inception and Construction, ending at Build and Test | 15 / 30 | Standard | Standard | `/aidlc classic` |
| **Express** | The lightest requirements-to-code-and-test path | 7 / 30 | Minimal | Minimal | `/aidlc express` |
| **Feature** | A production feature using the complete lifecycle | 30 / 30 | Standard | Standard | `/aidlc feature` |
| **Enterprise** | Regulated or high-assurance work with full traceability | 30 / 30 | Comprehensive | Comprehensive | `/aidlc enterprise` |
| **MVP** | A real first product increment without the Operation phase | 20 / 30 | Standard | Standard | `/aidlc mvp` |
| **Proof of concept** | Testing feasibility with the smallest useful implementation path | 5 / 30 | Minimal | Minimal | `/aidlc poc` |
| **Bugfix** | A known defect that needs a focused fix and regression test | 6 / 30 | Minimal | Minimal | `/aidlc bugfix` |
| **Refactor** | Improving existing code without changing product behavior | 7 / 30 | Minimal | Minimal | `/aidlc refactor` |
| **Infrastructure** | Environments, IaC, deployment foundations, or cost work | 12 / 30 | Standard | Standard | `/aidlc infra` |
| **Security patch** | A CVE or focused vulnerability response | 7 / 30 | Minimal | Minimal | `/aidlc security-patch` |
| **Workshop** | A facilitated training or group delivery session | 23 / 30 | Standard | Minimal | `/aidlc workshop` |

Stage counts describe the static route. They count the stages after
Initialization's three setup stages, which every profile runs first: the count
the plan offer gives. A stage marked conditional can still
self-skip when its condition does not apply, such as Reverse Engineering in a
greenfield project. For the exact stage-by-profile matrix, see
[Scopes, Depth, and Test Strategy](05-scopes-and-depth.md#stage-by-scope-matrix).

## `classic`

**Choose Classic when:** you want v1-style ceremony: Inception with one human
approval per stage, and Construction built Unit by Unit, where you approve each
Unit's code plan and, if you chose **Review each checkpoint**, its checkpoint (a
Unit's design stages have no stop of their own; team-owned Units keep their own
per-stage or end-of-Unit gates). It skips Ideation and leaves Operation as a
placeholder. Stage-declared execution modes and support agents are unchanged.

Classic is the implicit engine default when neither you nor
`AWS_AIDLC_DEFAULT_SCOPE` names another profile. In the conversational cold-start
flow, a rich task description may still receive an adaptive compose offer before
anything is created. Classic uses Standard artifacts and tests. Walking-skeleton
ceremony and summary confirmation are off. Sensors run and the learnings ritual runs.
Reviews are advisory (one pass per stage, findings at the approval gate; with Guard Policy off or relaxed the agent first fixes its own slips the review found and has them checked once);
reviews of Units a swarm builds keep the stage's own class. Guard Policy defaults to off:
plan re-approval, review freeze, state transition, and reviewer read scope stand aside
for undirected work and record a `GUARD_STOOD_ASIDE` row each time; Plan Approval is
still asked, by the engine. Human-turn authority and audit remain in force.

Use `/aidlc --sensors on|off`, `/aidlc --learnings on|off`,
`/aidlc --summary-confirmation on|off`, `/aidlc --plan-approval on|off`, or
`/aidlc --collaborators on|off` to override the scope for an intent (only you turn
plan approval off). `AIDLC_DISABLE_SENSORS=1`, `AIDLC_DISABLE_LEARNINGS=1`,
`AIDLC_DISABLE_SUMMARY_CONFIRMATION=1`, `AIDLC_DISABLE_PLAN_APPROVAL_GUARD=1`, and
`AIDLC_DISABLE_COLLABORATORS=1` force the respective ceremony off, even when the
intent says on.

Do not choose Classic when the problem itself is still unclear and would benefit
from market research, feasibility analysis, or explicit scope discovery; choose
Feature or Enterprise instead.

## `express`

**Choose Express when:** the requirements are already understood and you want
the shortest supported path through requirements, implementation, tests, and an
optional deploy tail.

Express skips Ideation, the design pass, Unit decomposition, Delivery Planning,
and CI Pipeline. It disables stage reviewer dispatch and uses Minimal artifacts
and requirement-driven tests. Reverse Engineering and deployment stages remain
conditional.

Express also turns sensors, learnings, and summary confirmation off.
Override them per intent with [`/aidlc --sensors on|off`](12-cli-commands.md#aidlc-sensors-learnings-summary-confirmation-ceremony-controls),
[`/aidlc --learnings on|off`](12-cli-commands.md#aidlc-sensors-learnings-summary-confirmation-ceremony-controls),
or [`/aidlc --summary-confirmation on|off`](12-cli-commands.md#aidlc-sensors-learnings-summary-confirmation-ceremony-controls).

Express's [Guard Policy](13-customization.md#guard-policy) defaults to off: plan
approval, review freeze, state transition, and reviewer read scope stand aside for
undirected work and record a `GUARD_STOOD_ASIDE` row each time. Human presence stays
on. Type `/aidlc --guard-policy strict` or `relaxed` to raise it for one intent.

Do not choose Express for ambiguous, cross-team, regulated, or architecture-heavy
work. Its speed comes from intentionally removing those decision surfaces.

## `feature`

**Choose Feature when:** you are building a production feature and want the
complete lifecycle at practical depth.

Feature runs all 30 stages after setup at Standard depth, from intent discovery through
design, implementation, deployment, and feedback. It gives the workflow the
widest opportunity to surface unknowns without the heavier documentation floor
of Enterprise.

## `enterprise`

**Choose Enterprise when:** the work is regulated, high risk, audit-sensitive,
or requires formal compliance and operational evidence.

Enterprise runs all 30 stages after setup at Comprehensive depth. It retains market,
compliance, security, design, observability, incident-response, and performance
work because the cost of an undocumented decision is higher than the cost of
the additional ceremony.

## `mvp`

**Choose MVP when:** you are shipping a real first product increment, not merely
testing whether an idea is possible.

MVP keeps the full Inception and Construction design/build path at Standard
depth. It trims selected Ideation ceremony and skips the Operation phase. Move
to Feature or Enterprise when the product needs production operations and the
full feedback lifecycle.

## `poc`

**Choose Proof of Concept when:** the primary question is whether an approach can
work.

PoC uses 5 stages at Minimal depth. It gets to requirements, code, and tests
quickly while omitting most product, design, and operational ceremony. A PoC is
evidence for a later decision; it is not the production-readiness profile.

## `bugfix`

**Choose Bugfix when:** the defect is known and the desired outcome is a focused
repair with verification.

Bugfix uses 6 stages at Minimal depth. It preserves workspace understanding,
requirements, Code Generation, Build and Test, and the deployment path while
dropping discovery, broad design, and unrelated Operation work.

Bugfix also turns learnings and summary confirmation off, so no stage keeps a
diary or asks "Keep that for next time?" after a correction. Sensors, stage approvals, and plan
approval stay on.

## `refactor`

**Choose Refactor when:** behavior should stay stable while internal structure,
maintainability, or technical debt improves.

Refactor uses 7 stages at Minimal depth. It emphasizes understanding the
existing code, defining the internal change, implementing it, proving behavior
did not regress, and carrying the verified result through deployment. Use
Feature instead if the work changes user-visible behavior.

## `infra`

**Choose Infrastructure when:** the outcome is an environment, IaC change,
deployment foundation, platform capability, or cost optimization.

Infrastructure uses 12 stages at Standard depth. It removes user-facing product
ceremony and concentrates on requirements, NFRs, infrastructure design, CI/CD,
deployment, and observability. Code Generation writes the IaC under Plan
Approval, and Build and Test runs its checks (for example `terraform validate`
or `cdk synth`) before Environment Provisioning applies it.

## `security-patch`

**Choose Security Patch when:** you are responding to a known CVE, vulnerability,
or narrowly scoped security defect.

Security Patch uses 7 stages at Minimal depth. It keeps the security-relevant
requirements, verification, implementation, and deployment path while avoiding
unrelated product ceremony. Use Enterprise for a broader security or compliance
program rather than a focused patch.

## `workshop`

**Choose Workshop when:** a facilitator is leading a training lab or coordinated
group session.

Workshop skips Ideation because the facilitator supplies the exercise, then runs
the Inception-through-Operation lifecycle at Standard depth. It deliberately
uses a Minimal test strategy to keep a teaching session moving and caps normal
reviews at one advisory pass. The multi-participant operating recipe is in
[Workshop Mode](workshop-mode.md).

## Let AI-DLC choose or compose

You do not need to memorize the profiles. Describe the work:

```
/aidlc Fix the login timeout bug
/aidlc Build a regulated payment approval service
/aidlc Create a lightweight prototype for the new search flow
```

When a stock profile fits what you describe, the assistant proposes it and
shows its stage and gate count for confirmation. Rich or ambiguous work
receives an offer to use the adaptive composer, which proposes a tailored stage
route and waits for approval before creating it.

You can force that path with:

```
/aidlc compose "harden the deployment pipeline and add observability"
```

## Construction approvals and execution

New source-producing solo Unit workflows default to building one Unit at a
time, serially, with verified completion checkpoints. This requires Unit
decomposition and an included source-producing per-unit stage. Design-only work
and profiles such as Express that skip Unit decomposition retain their existing
stage flow; team-owned Unit gates keep their separate policy. Existing workflows
and explicit iteration choices are not converted by the new defaults.

With skeleton-on, the first Unit is planned as the smallest working integrated
slice. Its applicable design work and Code Generation finish, a real integrated
check runs, and you approve the skeleton before later Units start (also over a
check that ran to its end and did not pass, unless your team has locked Guard
Policy to strict). A first
design document is not a working skeleton. Skeleton-off offers **Continue
automatically** / **Review each checkpoint** at Construction entry; skeleton-on
offers it after the skeleton checkpoint. A recorded choice is not repeated,
and you can explicitly grant or revoke autonomy during Construction.

Approval policy and execution are separate. To fan out eligible Code Generation
batches, explicitly choose stage-major order and swarm execution; guided and
automatic batch completion are both supported. Unit-major stays serial.
Verification command selection and, when it is on, pre-generation summary
confirmation still need your answer, and so does Plan Approval for every Unit
while [plan approval](13-customization.md#plan-approval) is on; eligible swarm plans can share one question with
**Approve all**, with individual receipts. The recorded,
human-authorized verification command is reused at every Unit/batch checkpoint;
changing it requires a new human receipt. The failures Construction stops on ([Halt-and-ask on failure](04-phases-and-stages.md#halt-and-ask-on-failure)) still halt. Existing workflows retain their
recorded iteration and legacy behavior when the new checkpoint/execution fields
are absent. See [Construction commands](12-cli-commands.md#construction-order-and-execution).

## Related controls

The workflow profile chooses the route and defaults. You can independently tune:

- **Depth** with `--depth minimal|standard|comprehensive`.
- **Test strategy** with `--test-strategy minimal|standard|comprehensive`.
- **Review cap** with `--review adversarial|advisory|none`. The effective class
  is the stage's own declared class, lowered by this per-run cap when set,
  otherwise by the profile cap; neither ceiling can raise a stage past what it
  declares, and a set per-run cap replaces the profile cap. Reviews of Units a
  swarm builds keep the stage's own class.

These overrides do not turn one profile into another; they adjust the selected
profile. See [Scopes, Depth, and Test Strategy](05-scopes-and-depth.md) for the
normative routing matrix and override semantics.
