---
description: Onboard a checkout for lean lanes using an external project record.
argument-hint: <path-to-checkout-or-blank-for-here>
---

Onboard the checkout: $ARGUMENTS

Load the `crew-onboard` skill (`skills/crew-onboard/SKILL.md`) and follow it for
the target above. That skill owns the procedure; this command only names it and
passes the target through.

If no target is given, onboard the current working directory. Use bare `crew onboard` to migrate an existing repository record; use `crew onboard --check <draft.json>` to calibrate one.

To set up the project board, follow the skill's board section: run `crew onboard --boards`, ask the operator to confirm or change the mapping, then run `crew onboard --board <draft.json>`. It needs no recalibration.
