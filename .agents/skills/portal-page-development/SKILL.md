---
name: portal-page-development
description: >-
  Build, update, or redesign React pages under client/portal/ using the
  Athletic Clarity design system, portal wiring, shared CSS safety rules, and
  mobile-first review flow. Use when creating a new portal page, modifying an
  existing client/portal/*.jsx page, or prototyping a portal UI redesign.
---

# Portal Page Development

## Design System & Mobile-First

- Follow `DESIGN.md` ("Athletic Clarity" tokens):
  - Colors: `--primary: #3246e5`, `--secondary-accent: #fd8b00`, `--background: #f8f9fa`, `--surface: #ffffff`, `--outline: #e1e3e4`
  - Typography: `Russo One` for uppercase headers, `Roboto` for body and labels
  - Container: centralized `1200px` max-width on desktop
- Coaches primarily use mobile—design the mobile layout first (`360px`–`390px` viewport) with zero horizontal scrolling, then expand for desktop.

## Mockup-First Prototyping (When Redesigning)

- For visual mockups, use `image-generator` if requested.
- To let the user test layout and interactions before coding (or if image generation is unavailable), build an interactive standalone HTML mockup using the `generative_ui` skill conventions with a `390px` / `360px` mobile width toggle.

## New Portal Page Wiring Checklist

1. Create `client/portal/<page>.jsx` (single React component, descriptive non-typed variable names, importing `Nav`, `./include/index.css`, and page CSS) and `client/portal/include/<page>.css`.
2. Add the webpack `entry` and an `HtmlWebpackPlugin` entry outputting `./portal/<page>.html` in `webpack.common.js`.
3. Wire the navigation item and active-section regex in `client/portal/nav.jsx` if requested.
4. Add Express routes in `server/apirouter.js` (`authAPI` + `hasAnyPrivilege(...)`) and handlers in `server/api.js`, reusing existing internal `/data/*` endpoints in `server/datarouter.js` / `server/data.js` whenever possible.
5. Include `.pageLoading` (`/media/wrestlingloading.gif`) and `.noAccess` unauthorized guard matching existing portal pages.

## Shared CSS Safety Map

Check all callers before modifying these stylesheets so edits do not cause unintended regressions:

- `client/portal/include/index.css` — shared by every portal page
- `client/portal/include/newwrestler.css` — shared by `newwrestler.jsx` and `duplicates.jsx`
- `client/portal/include/dualreport.css` — shared by `dualreport.jsx`, `teamleaderboard.jsx`, and `teamweightclass.jsx`
- `client/portal/include/opponent.css` — shared by `opponent.jsx` and `opponentlive.jsx`
- `client/portal/include/schedule.css` — shared by `teamschedule.jsx` and `allschedule.jsx`
- `client/portal/include/wrestler.css` — shared by `wrestler.jsx` and `wrestlersearch.jsx`

## Reusable Portal Patterns

- **School/team selector:** Classification/Region `<optgroup>` dropdown (see `client/portal/opponentreport.jsx` and `server/api.js` `/data/school` fetch excluding Fort Mill).
- **Varsity weight-class qualification & division matching:** Reuse the pattern from `client/portal/opponentreport.jsx` and `client/portal/opponentmatch.jsx` (`parseWeightClass`, `matchesDivision`, Nov 1 – Mar 1 season window).
- **Season selector:** Use `getSeasonOptions` from `server/leaderboardData.js`.

## Validation (Before Manual Testing)

1. Run syntax checks inside `node:alpine` Docker:
   - Server JS: `docker run --rm -v "$(pwd):/app" -w /app node:alpine node --check server/<file>.js`
   - Portal JSX: `docker run --rm -v "$(pwd):/app" -w /app node:alpine npx babel client/portal/<page>.jsx --out-file /dev/null`
2. Do **not** add or run Jest tests and do **not** run `npm run build` yet.
3. Return a concise manual verification checklist covering both desktop and mobile (`360px`–`390px`) views.
