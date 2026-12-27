---
name: mongosh-fix-script
description: >-
  Author and validate safe mongosh data-remediation scripts in the working/
  directory for the fortmill MongoDB database. Use when creating or updating a
  one-off MongoDB cleanup or data-fix script.
---

# Safe `mongosh` Fix Scripts

## File Location & Naming

- Place one-off remediation scripts in `working/` (which is `.gitignore`d).
- Use a `.mongodb.js` extension (e.g., `working/fix-<issue>.mongodb.js`).
- Start every script with a usage comment:
  ```js
  // Usage:
  //   mongosh "<connection-string>/fortmill" working/<script>.mongodb.js
  ```

## Safety Boilerplate

- Include an explicit preview toggle at the top:
  ```js
  const DRY_RUN = true;
  ```
  (Only default to `false` if the user explicitly asks for it.)
- Guard database selection when `mongosh` connects without a DB name:
  ```js
  const targetDb = db.getName() === "test" ? db.getSiblingDB("fortmill") : db;
  ```
- Track and print a clear end-of-run summary of inspected, matched, updated, deleted, and skipped counts.

## Domain & Scoping Guardrails

- **Always scope by `eventSystem`:** Explicitly filter queries and mutations by `eventSystem` (e.g., `eventSystem: "WrestlingPortal"` for WrestlingMill internal duals) so `Flo`, `Track`, and other external systems are never modified unintentionally.
- **Preserve intentional legacy records:** Exclude known exceptions such as the 2024 `WrestlingPortal` record `Duals Trueup` (`sqlId: 41480`, `systemId: ""`).
- **Verify cross-collection links:**
  - `wrestlerevents` links to `events` via `systemId` (the string form of `events._id`) and/or `sqlId`.
  - `teamevents.eventId` can be stored as either a string **or** an `ObjectId` — always match both forms.
  - Check for orphaned `wrestlerevents` left behind when `events` records were deleted and recreated.
  - Distinguish multi-division tournaments from single-division duals before updating `teamevents.division`.

## Validation in Docker (`node:alpine`)

1. **Syntax check:**
   ```bash
   docker run --rm -v "$(pwd):/app" -w /app node:alpine node --check working/<script>.mongodb.js
   ```
2. **In-memory simulation:**
   Run a quick in-memory mock-`db` test inside `node:alpine` confirming:
   - `DRY_RUN = true` performs `0` writes.
   - `DRY_RUN = false` applies only the intended updates/deletes while leaving excluded legacy records and other `eventSystem` documents untouched.
   - Report the expected counts before handing the script to the user.
