---
name: build-commit-push
description: >-
  Run the production webpack build in node:alpine Docker, inspect rebuilt
  bundles and diffs, group changes into logical commits, and push to
  origin/main. Use when the user asks to build, commit, and push changes after
  manual testing.
---

# Build, Commit, and Push

Use this skill only after manual testing is complete and the user asks to build, commit, and push.

## Steps

1. **Inspect repository state and recent history:**
   Run `git status --short`, check the current branch (`main`), and run `git log -n 5 --oneline` to inspect pending changes and match the repository's concise imperative commit message style.

2. **Run the production webpack build in Docker:**
   ```bash
   docker run --rm -v "$(pwd):/app" -w /app node:alpine npm run build
   ```
   - Expect ~60s execution time.
   - 3 standard webpack bundle-size warnings are normal.
   - Stop and report on any compilation error; do not commit or push a broken build.

3. **Verify rebuilt bundles and working tree after build:**
   Run `git status --short` again:
   - Confirm only the expected source files and rebuilt `client/static/*` bundles are modified or added.
   - Remember that shared CSS (e.g., `newwrestler.css`, `dualreport.css`) or `client/portal/nav.jsx` changes will legitimately rebuild multiple bundles.
   - Verify `working/` remains untracked/ignored (per `.gitignore`) and no temporary or scratch files will be staged.

4. **Create logical commit(s):**
   - If multiple unrelated features or fixes are pending in the working tree, stage and commit them separately with concise imperative commit messages matching `git log` history (e.g., `Use UTC day boundaries in weeklyEmailLoad to include Monday events`).
   - Otherwise, stage the expected source and bundle files and create a single clean commit.

5. **Push and verify clean tree:**
   ```bash
   git push origin main && git status --short
   ```

6. **Report results:**
   Summarize:
   - Build outcome (time / warning count / zero errors)
   - Each commit SHA, message, and changed file count
   - Push commit range on `origin/main` and clean working tree confirmation
