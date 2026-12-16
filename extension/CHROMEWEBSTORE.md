# Chrome Web Store Listing — Sauri

Last updated: 2026-12-16. Version: 0.9.4. Status: draft, not submitted.

## Store listing
Name: Sauri. Category: Productivity. Primary language: Spanish, with English localization.
Single purpose, short and detailed descriptions: [Spanish](store/es/listing.md), [English](store/en/listing.md).

## Graphics and assets
Store icon: `public/icons/icon-128.png` (128 × 128 PNG).
Screenshots are pending in the repository: four 1280 × 800 screenshots and the 440 × 280 and 1400 × 560 promotional tiles are prepared locally but not committed yet.

## Permission justifications
One justification for each of the eight permissions and two host patterns in `manifest.json`:
[Spanish](store/es/permissions.md), [English](store/en/permissions.md).
No notifications permission or broad host access.

## Privacy and data use
The extension handles selected audio/video, optional microphone audio, recorded-tab title/link, preferences, and the local pairing credential. These stay on the device; uploads target the local app. No analytics, advertising, sale of data, credit use, or unrelated data use. Pending media is retained until successful upload; uninstalling or clearing extension data can lose pending media. See the localized permission documents for retention details. Do not claim that no personal data is handled: recordings can contain personal communications and sensitive page content.

## Privacy policy and developer information
Privacy policy: https://lufermalgo.github.io/sauri/privacidad.html (`landing/privacidad.html`, published with the landing page; it names the contact email). Owner must still confirm the publisher name and contact email and supply a support URL. These are not invented here.

## Distribution
Owner intends public Chrome Web Store distribution; owner handles registration, fee, and submission. No publication was performed.

## Version history
| Version | Date | Changes | Status |
| --- | --- | --- | --- |
| 0.9.4 | 2026-12-03 | Texts name the computer's operating system (macOS, Windows or Linux) instead of assuming macOS, now that the desktop app runs on all three. No permission or manifest change besides the version. | Draft |
| 0.9.2 | 2026-11-19 | Finds the desktop app on its new port 41750 and, during the transition, on 8000. Adds the host pattern `http://localhost:41750/*`: same host as before, so Chrome shows no new permission warning (see the permission documents). | Draft |
| 0.9.1 | 2026-11-18 | Automatic desktop pairing without sign-in; offline queue retained; notifications permission removed. | Draft |

## Review notes and packaging
`npm run build -w extension` produces `extension/dist/sauri-extension.zip`. Only built runtime files are included, not source, secrets, dependencies, or this store material. Requires the system `zip` command (available on macOS and Linux).

Before submission: owner supplies the missing public/contact fields and screenshots; confirms the production extension ID is allowed by the local app (`SAURI_EXTENSION_ORIGINS`). The known development ID is `ilnkkojmkfnbdilogldabpodoobfigce`; a store-assigned ID is not verified here. Install the generated package with the allowed ID and verify pairing and recording on the real desktop app (macOS, Windows or Linux) before submission.
