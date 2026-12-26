# Your own storage

Goal: families keep their portfolio in a place **they** own, so we do not host or control their children's data.

## The model: words and a map here, files in your storage

Each photo or file is one row in `media`. It is either held by the app (`file` is set) or linked (`file` is empty and `ref` says where it is):

```json
{ "kind": "s3", "store": "s3.eu-west-1.amazonaws.com/our-bucket", "id": "pics/2024/IMG_1.jpg" }
```

- `store` names the storage and never contains a key. Connecting the same storage on another device gives the same name, which is how every file is found again.
- The browser reads linked files directly from the storage. Small previews are cached on the device. The server never sees the file or the key.
- Files added from a phone or computer are first written to the storage as `photo-<date>-<random>-<name>`, then linked.
- **Move to my storage** copies files the app still holds, checks the storage lists each one at the right size, and only then drops the app's copy.
- Deleting a moment removes the link, not the file.
- `kaizen-backup.json` holds a stamp of the last save. If it is not this device's stamp, the app asks before saving over it, so a fresh install or a second phone cannot wipe a good backup.

**Limits to know about**
- A linked photo is visible only on devices where that storage is connected. Relatives and a child's own login see "Kept in …" instead.
- Two devices do not merge. The second one is asked to bring back the newer copy or replace it.
- Links follow a file's path (S3, Azure, folder), so renaming or moving a file breaks its link. Google Drive links survive renames.
- HEIC photos show in Safari; other browsers offer a download.
- The backup contains your sign-in (hashed). If you forget the password, `kaizen-folio.json` and `portfolio.html` in your storage are still readable without it.

## Where this stands

| Step | What | Status |
|------|------|--------|
| 1 | Connect a Google Drive, keep several storages, pick a default, save a small readable copy (and optionally the full ZIP with photos) into the family's own Drive | **This change** |
| 2 | Local-first: the working copy lives in the user's browser and syncs to their storage, so our server holds nothing | **Done.** Private mode runs the whole app in the browser (`engine/` bundled into `public/engine.js`, SQLite via sql.js, photos in IndexedDB). Changes auto-back-up to the default Drive about 20 s after you stop; a new device restores from Drive. |
| 3 | More places: S3-compatible buckets (R2, Backblaze, AWS), Azure Blob, and a local folder or external drive (desktop Chrome/Edge only; iPhone and iPad browsers cannot pick a folder) | **Done.** S3-compatible buckets, Azure Blob and a local folder, all behind the same small interface (`public/providers.js`). |

## How step 1 works

- The browser signs in to Google (Google Identity Services) and talks to Google Drive **directly**. The access token lives in memory only and never reaches our server.
- Scope is `drive.file`: the app can only see the "Kaizen Folio" folder it creates, nothing else in the Drive.
- The list of connected storages is kept in this browser (`localStorage`, key `kaizen.storages.v1`). It holds names, folder ids and last-saved times, never a token.
- **Save portfolio** writes four small files, replacing them each time (no pile-up): `kaizen-folio.json` (every record), `portfolio.html` (a readable page), `README.txt`, `manifest.json`.
- **Save with photos** also writes `kaizen-folio-latest.zip`, the same archive as "Download everything".
- If the folder is deleted in Drive, the next save makes a new one.
- Server side: `GET /api/vault-config` (the public client id) and `GET /api/export/light` (the small copy), both parents-only. The Content-Security-Policy allows only `accounts.google.com/gsi/client` and `www.googleapis.com` in addition to this site.

## Turning it on (one-time, by the app owner)

1. Google Cloud Console: create a project and enable the **Google Drive API**.
2. OAuth consent screen: type External, add the `.../auth/drive.file` scope. While in "Testing", add each family's Google address as a test user (limit 100, and Google shows an "unverified app" notice). Publish to production when ready; `drive.file` is a non-sensitive scope, but check Google's current rules at that point.
3. Credentials: create an **OAuth client ID**, type Web application. Authorized JavaScript origins: `https://kaizen-folio.onrender.com`, `https://www.kaizenfolio.com`, `https://kaizenfolio.com`.
4. For picking files that are already in Drive, also enable the **Google Picker API** and create an **API key**, restricted to your site's addresses and to the Picker API. Set `GOOGLE_API_KEY` to it and `GOOGLE_APP_ID` to the project **number**. Without these two, Drive still works for saving and backup, but only files the app saved itself can be chosen.
5. Copy the Client ID (it is public, not a secret) into the Render environment variable `GOOGLE_CLIENT_ID` and redeploy.

Until `GOOGLE_CLIENT_ID` is set, Settings shows "Google Drive is not switched on yet".

## Known limits of step 1

- The hosted app is still the working copy; Drive holds a safety copy. Step 2 removes that.
- "Save with photos" builds the ZIP in the browser's memory. Very large libraries (many videos) may not fit on a phone; the small copy always works.
- Saving is manual. Automatic saving after each change comes with step 2.
- Restoring from Drive is not built yet; the ZIP and JSON are plain files the family can open or re-import later.

## Private mode (step 2)

- Switch it on from the sign-in screen or Settings. The hosted server then sees nothing: the service worker answers `/api`, `/media` and `/buddy-pic` from the in-browser engine.
- Rebuild the engine after changing server code: `npm run build:engine` (commit `public/engine.js` and `public/sql-wasm.wasm`; the host does not build).
- **Backup** (`Vault.backupPrivate`): the small readable portfolio, plus `kaizen-private.db` (the whole database) and `media-<name>` for every photo or file. Photos are only uploaded when new. The database holds password hashes, so keep the folder private.
- **Restore** (`Vault.restorePrivate`): checks the database file first, then clears this browser and loads the copy. Offered on the first-time screen and per storage in Settings.
- The Google sign-in is memory-only. After reopening the app a silent save may need one tap on the "Tap to save to your Drive" chip.
- Not in private mode yet: sample moments, and other family accounts on other devices (one device owns the data; relatives can use the saved `portfolio.html`).
- Deleted photos stay in Drive until you remove them there.

## More places (step 3)

Everything talks straight from the browser to the owner's storage. The page's Content-Security-Policy only allows `*.amazonaws.com`, `*.r2.cloudflarestorage.com`, `*.backblazeb2.com`, `*.wasabisys.com` and `*.blob.core.windows.net` (plus Google), so a self-hosted MinIO is not supported yet.

**S3-compatible bucket** (AWS S3, Cloudflare R2, Backblaze B2, Wasabi)
1. Make a bucket and an access key that can only reach that bucket (list, get, put; and delete if you want *Remove my data* to work there).
2. Allow this website in the bucket's CORS settings. Example:
   ```json
   [{ "AllowedOrigins": ["https://kaizen-folio.onrender.com"], "AllowedMethods": ["GET", "PUT", "DELETE"],
      "AllowedHeaders": ["*"], "ExposeHeaders": [], "MaxAgeSeconds": 3600 }]
   ```
3. In Settings, Connect storage, S3-compatible bucket: address, region (R2 uses `auto`), bucket, access key, secret key. Requests are signed in the browser (AWS Signature V4, checked against the AWS documentation example in `test/providers.test.js`). The key is kept in this browser only and removed when the storage is forgotten.

**Azure Blob**
1. Create a container, enable CORS for Blob service (allowed origin = this site; methods GET, PUT, DELETE; headers `*`).
2. Container, Shared access tokens: permissions Read, Add, Create, Write, List (and Delete, optional) and an expiry far enough ahead. Copy the Blob SAS URL and paste it. Revoking or letting it expire stops access.

**Folder or external drive** (desktop Chrome or Edge only)
Choose a folder; a "Kaizen Folio" folder is made inside. The folder handle lives in this browser's IndexedDB. After a restart the browser asks for permission again, which shows as the "Tap to save" chip. iPhone and iPad browsers cannot pick folders.

Files are the same everywhere: `kaizen-folio.json`, `portfolio.html`, `README.txt`, `manifest.json`, and in private mode `kaizen-private.db` plus `media-<name>` for each photo.
