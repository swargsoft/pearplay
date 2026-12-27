# Code Signing Guide

Builds are currently **unsigned**. Users see a Gatekeeper/SmartScreen warning.
Follow the steps below when you're ready to enable signing.

---

## macOS (Apple Developer — $99/yr)

### 1. Get the certificate
1. Enroll at [developer.apple.com](https://developer.apple.com)
2. Go to **Certificates, IDs & Profiles** → create a **Developer ID Application** cert
3. Download and double-click to install into Keychain
4. Export from Keychain → **Export as .p12** → set a strong password

### 2. Add GitHub secrets
```
APPLE_CERTIFICATE          → base64 -i cert.p12 | pbcopy
APPLE_CERTIFICATE_PASSWORD → the .p12 export password
APPLE_ID                   → your Apple ID email
APPLE_ID_PASSWORD          → app-specific password from appleid.apple.com
APPLE_TEAM_ID              → 10-char ID from developer.apple.com/account
```

### 3. Install signing packages
```bash
cd apps/desktop
npm install -D @electron/osx-sign @electron/notarize
```

### 4. Enable in forge.config.js
Uncomment the `osxSign` and `osxNotarize` blocks.

---

## Windows (DigiCert / Sectigo — ~$200-400/yr)

### 1. Get the certificate
1. Purchase an **EV Code Signing** or **OV Code Signing** cert from
   [DigiCert](https://www.digicert.com) or [Sectigo](https://sectigo.com)
2. Export as `.pfx` with a password

### 2. Add GitHub secrets
```
WINDOWS_CERTIFICATE          → base64 -i cert.pfx | pbcopy   (macOS/Linux)
                                [Convert]::ToBase64String([IO.File]::ReadAllBytes('cert.pfx')) | clip  (Windows)
WINDOWS_CERTIFICATE_PASSWORD → the .pfx password
```

### 3. Enable in forge.config.js
Uncomment the `certificateFile` and `certificatePassword` lines in the
`maker-squirrel` config block.

---

## Unsigned workaround (for users until certs are purchased)

**macOS** — right-click the `.app` → Open → Open anyway
or run:
```bash
xattr -rd com.apple.quarantine /Applications/PearPlay.app
```

**Windows** — click "More info" → "Run anyway" on the SmartScreen dialog
