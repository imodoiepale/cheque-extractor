# Chrome Web Store publishing handoff

18 October 2026. No store upload or submission was performed.

## Prepared

- Built `dist/kyriq-extension-1.0.1.zip` with the existing `chrome-extension/package_store.py` (20 files, approximately 122 KB).
- Ran `node chrome-extension/check-parity.mjs`: 11 checks passed. This is a static consistency guard, not a live QuickBooks test.
- Manifest V3, side panel entry point, version 1.0.1. Permissions: storage, tabs, alarms, sidePanel. Packager excludes unused popup and development material.
- Existing `docs/chrome-web-store/SUBMISSION.md` records item ID `acmmjfmlpemmigbbpkohebaehnofcdkg` as Draft. That is repository evidence only; current dashboard state is unverified. Prefer continuing that item after checking ownership/status instead of creating another listing.
- Existing icons and promo tiles are under `chrome-extension/store-assets/`. These retain the current visual brand; rebuild after implementing the new brand.

## Resolve before submission

1. Confirm the developer account and existing draft in the dashboard. Account registration and any required registration fee are completed by the owner. Official instructions: https://developer.chrome.com/docs/webstore/register/.
2. Decide which release is being submitted. This ZIP contains the current UI, not the proposed premium redesign. After implementing changes, use an appropriate version greater than any uploaded release, rerun checks and rebuild.
3. Capture the running extension with sandbox/demo records. At least one real screenshot is still needed according to the existing submission pack. Do not upload generated concept boards as product screenshots. Inspect the current listing requirements: https://developer.chrome.com/docs/webstore/cws-dashboard-listing/.
4. Reconcile listing claims with code. The existing submission description says amounts/payees/dates are never changed, but the side panel exposes `fixDiscrepancyInQB` and the worker contains discrepancy handlers. Trace and test that path before retaining that promise. The statement that nothing runs on other sites should also distinguish content-script scope from the extension's backend/network activity.
5. Remove or correct the hardcoded $300/year in sidepanel/sidepanel.html using verified pricing. Do not copy old README accuracy or pricing claims.
6. The public https://kyriq.com/privacy page was retrievable through the web reader, but its returned text says images are processed in memory and not permanently stored unless opted in, while the local source describes retained documents/images. Reconcile this deployment/source discrepancy and the retention section before submission. Verify support URL/contact ownership. Review AI processing/retention and security claims against actual provider settings; existing text is not proof of guarantees. Privacy declarations must match the packaged implementation: https://developer.chrome.com/docs/webstore/cws-dashboard-privacy/.
7. Manually test sign-in, reconnect, account switching, upload, matching, mismatch review, one-item approval, clearing in the correct QuickBooks company, and failed/expired sessions. Never use a real client's data in public captures or reviewer credentials.

## Dashboard sequence

Open https://chrome.google.com/webstore/devconsole and select the verified existing item. Upload the ZIP; complete Store listing, Privacy practices, Distribution and reviewer testing instructions. Reuse only the code-accurate fields in docs/chrome-web-store/SUBMISSION.md after resolving the contradictions above. Supply a working test path and dedicated test access if required; never put credentials in the repository. Review the exact proposed public listing and visibility before submitting. Submission starts Google's review; it does not guarantee publication or immediate availability.

Official publishing workflow: https://developer.chrome.com/docs/webstore/publish/.

## Scope of this handoff

The generated images and design brief are ready for implementation review. The package is structurally prepared and has passed existing static checks. It is not represented as approved, live-tested, redesigned, uploaded or published.
