# Agent and contributor notes

This is a public repository. Do not commit secrets, `.env`, server hostnames, or personal data
(real player names, IP addresses, BattleTags, or visitor logs). `.env.example` is the only env
file that belongs in git.

## Layout screenshots

Visual baselines live in `tests/layout/baseline/`. They are pixel comparisons, so they have to be
produced by one renderer.

- Do not regenerate them with a local browser, Playwright on the host, or by editing the PNGs.
- The only update command is `npm run test:layout:update-baselines`. It renders inside
  `mcr.microsoft.com/playwright:v1.65.2-noble` (the image and fonts CI uses; the digest is in
  `tests/layout/pinned.sh`).
- Update baselines only when an intentional UI change (markup, CSS, or layout) changes those
  pixels, and commit the new PNGs in the same commit as that change.
- Refreshing `public/planner-data.json` or `src/bis-lists.json` must not change baselines. Layout
  tests render from the frozen copies in `tests/layout/catalog/`.
- Without Docker, open Actions → Layout tests → Run workflow, enable "Regenerate visual baselines",
  and download the `layout-baselines` artifact. Do not commit screenshots from anywhere else.
- Required-element and functional checks stay mandatory. Do not relax them to make a visual diff pass.

`npm run test:layout` on the host is for the functional checks. A visual failure there is not a
reason to rewrite baselines.
