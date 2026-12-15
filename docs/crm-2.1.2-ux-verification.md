# CRM 2.1.2-rc.1 UX refinement

Baseline: 30b70c920749057328b7937c13c2c03f55d3a13e (2.1.1 pilot). This is a candidate, not a production release.

- Retain the existing palette, typography and screen structure; no dependency, server API or schema changes.
- Global search separates keyboard scroll from touch browsing and asynchronous results; clear keeps focus.
- Contact controls make changed phone details and pending number verification explicit. System dialing still requires the existing CRM read-back.
- Attendance shows only applicable actions and keeps corrections on the original member. Follow-up review distinguishes new submission from read-back and blocks incomplete selections.

## Release gates

1. Run `pnpm build` and `pnpm test` with Node 24 and pinned pnpm. Run desktop and mobile Chromium/WebKit scripts on synthetic data; additionally test delayed customer switch/dial cancellation, save/read-back of the same follow-up, attendance corrections, keyboard focus, and reduced motion.
2. Rebuild both workspace entries and run the offline upgrade check described in [the 2.1.1 verification notes](crm-2.1.1-verification.md). Generation of the classic archive is required for the release image.
3. Verify the actual production image and its rollback copy, app and database readiness, and queue/backup state. Switch only the app image. Keep production checks read-only and do not join a call or modify real records during acceptance.
4. After production smoke checks, publish the release from the exact verified commit and record the previous app image for rollback. A branch or CI success alone does not establish deployment.
