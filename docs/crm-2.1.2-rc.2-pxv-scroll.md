# CRM 2.1.2-rc.2: customer table touch scroll

Deployed baseline for comparison: c2e8be7 (2.1.2-rc.1). Reports on Huawei Pura X View concern the main workspace's customer **table**, not the default mobile cards or the pinned classic bundle.

The wide table now has a bounded native scroll area on mobile, can pass vertical gestures to the page at its edges, and does not force a horizontal axis. Resize grips still allow vertical gestures and pinch zoom. A short coarse-pointer landscape viewport can scroll the outer page rather than clipping the entire customer workspace. Desktop mouse layout, customer IDs, filters, draft persistence, dialing, styling and server data contracts are unchanged.

Use synthetic contacts for mobile widths and desktop; start a vertical and a horizontal gesture inside the table, confirm independent movement, and verify no call or write. Confirm normal navigation, WebKit visual checks and offline upgrade with the separate classic entry. Emulation is not a Huawei browser or a hardware result. For a physical recheck, open the new online build without clearing site data; test the same table in portrait and landscape.
