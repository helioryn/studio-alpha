# Feature system

How Studio captures, shapes, and triages product ideas across managed apps. Ideas are cheap to
capture and cost nothing until the owner says **go** (see `policy/autonomy.md`).

## Apps in this system

| App | Prefix | Map | Registry status |
| --- | --- | --- | --- |
| Example App | `E-###` | [example.md](example.md) | template — onboarding a project adds its row |

## New app?

Onboarding a new project includes a feature map here (see `templates/project-onboarding.md`): copy
an existing map as the shape, add its row to the table above, then capture the owner's ideas.

## Flow

```
Capture (Inbox)  ->  Shape (card)  ->  Triage (Now/Next/Later/Parked/No)  ->  Approved task -> build
   raw one-liner     5 questions         owner picks + pillar balance          ledger + brief
```

Nothing is built from an Inbox item or a card until the owner approves it as **Now**. A map/pillar
is just a thinking surface — not a project start or an onboarding decision.

## Idea card template

- **ID / title:** `<PREFIX>-### — short name`
- **Status:** Inbox | Shaped | Triaged | Approved | In build | Shipped | Parked | No
- **Pillar:** one of that app's pillars (in its map)
- **Pitch:** one sentence — what it is and for whom
- **Moment:** the trigger/situation where a user needs it
- **Today vs after:** what they do now, what changes
- **Smallest v1:** the thinnest version worth shipping; what is explicitly later
- **Platforms:** where it lives
- **Depends on:** data/content, AI vs deterministic, offline-first, i18n, sync, security
- **Trust guardrails:** grounding/accuracy, attribution/licensing, privacy, accessibility, tone, data safety
- **Effort / confidence:** S (≤2d) · M (≤1w) · L (≤3w) · XL; H/M/L confidence
- **Success signal:** how we know it worked
- **Decision:** Now / Next / Later / Parked / No + owner note + date

## Interview loop

The owner talks; Studio writes. Per idea, Studio asks only what is missing:

1. **Moment** — what is happening when the user reaches for this?
2. **Who** — existing users or a new kind of user? which platform?
3. **After** — what does success feel like in one sentence?
4. **Smallest v1** — what's the minimum version that already helps?
5. **Never** — what must never happen (accuracy, licensing, privacy, offline, tone, cost)?

Studio echoes each idea back as a one-line card summary and asks only: **Now / Next / Later / Parked?**
