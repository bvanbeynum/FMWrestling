# The Wrestling Mill — Project Rules

## Verification & Build Policy

- **No automated tests unless requested:** Do not add or run automated Jest tests unless explicitly asked.
- **No build during implementation:** Do not run `npm run build` during feature or bug-fix implementation. Production builds run only during the explicit build/commit/push workflow after manual verification.
- **Lightweight syntax checks + manual checklist:** After edits, run lightweight syntax checks in `node:alpine` Docker (`node --check` for server JS, Babel parse for JSX) only when helpful, and always end with a clear manual verification checklist.

## Docker Execution

- Never run Node.js or Python locally.
- Run all Node, npm, and Babel commands inside `node:alpine` Docker with the current directory mounted to `/app`:
  `docker run --rm -v "$(pwd):/app" -w /app node:alpine <command>`
- Run all Python commands inside `python:alpine` Docker with the current directory mounted to `/app`.

## Code & Architecture Style

- **Portal pages (`client/portal/*.jsx`):** Keep each page in a single React component. Do not split JSX into extra functions purely for layout; only extract helper functions for deduplication or pure domain logic.
- **Naming:** Use descriptive variable and function names. Never use single-letter identifiers (even in callbacks or loops) and do not embed variable types in names (avoid `arr`, `str`, `obj`, `num`, `bool`, etc.).
- **3-layer server architecture:**
  1. Express API routes in `server/apirouter.js` (`authAPI` + `hasAnyPrivilege`)
  2. Orchestration and business logic in `server/api.js`
  3. Internal data layer routes in `server/datarouter.js` (`authInternal`) and Mongoose queries in `server/data.js` (`server/schema.js`)

## Wrestling Domain Invariants

- **UTC dates:** Event dates in MongoDB (`events`, `wrestlerevents`, `teamevents`) are stored at midnight UTC (`YYYY-MM-DDT00:00:00.000Z`). Always compute date range boundaries and ISO date-only strings in UTC (`Date.UTC(...)`, `getUTCFullYear()` / `getUTCMonth()` / `getUTCDate()`), never local server time (`EST`/`EDT`).
- **Dual division priority:** When resolving division for duals, prioritize `matches[0].division`, then `matches[0].divisionConvert`, then `teamevents.division` / `event.division`, falling back to `"Varsity"`.
- **Weight classes & season window:** Standard 14 weight classes are `["106","113","120","126","132","138","144","150","157","165","175","190","215","285"]` (normalize `HWT`/`HVWT`/`Heavyweight` to `"285"`). The wrestling season runs Nov 1 – Mar 1, rolling over in September (`month >= 8 ? year : year - 1`, formatted `YY-YY`).
- **Event systems:** Data comes from multiple systems (`WrestlingPortal` = WrestlingMill internal duals, `Flo`, `Track`, etc.). Never mutate non-`WrestlingPortal` data unless explicitly requested.
