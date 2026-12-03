# Bucket Storage (bring your own storage) — prototype

Scribe normally signs in to a hosted tributary server. As an alternative, a
user can store their library in an S3-compatible bucket they own (Cloudflare
R2, AWS S3, Tigris, MinIO, ...). No tributary server is involved: the browser
talks to the bucket directly using `ObjectStoreServer` and `S3ObjectStore`
from `tributary-client`.

## Signing in

- On the hosted sign-in screen, choose **Use your own storage bucket instead**.
- A deployment built with `VITE_STORAGE_BACKEND=s3` has no hosted sign-in and
  always shows the bucket sign-in. Such a build needs no Supabase settings.

The form asks for:

| Field | Notes |
|-------|-------|
| Endpoint | Service URL without the bucket, e.g. `https://<account-id>.r2.cloudflarestorage.com`. Must be `https` (plain `http` is allowed for `localhost`). |
| Bucket | Bucket name. |
| Region | SigV4 signing region. `auto` for R2. |
| Folder prefix | Optional. Lets several apps or accounts share one bucket without sharing settings. |
| Access key ID / Secret access key | Credentials with read, write, list and delete access to the bucket. |
| Account name | Any name or email. Combined with the password to derive the encryption keys. |
| Password | Never leaves the device. |

Connecting first checks that the bucket is reachable and that it enforces
conditional writes (`If-None-Match: *`); a service that does not is refused,
because stream consistency depends on it.

## Accounts

There is no signup step. Keys are derived from the account name and password
exactly as for hosted accounts, so the same name and password give the same
library on every device.

- The **first** sign-in with a new account name creates the account's home
  library and records its public key in the bucket (as an account config
  entry named `account-key:{account name}`).
- **Later** sign-ins must derive the same public key. A wrong password is
  reported as such instead of silently creating a second, empty library.
- There is no password reset: the password is the key.

Account config (including the encrypted-local-storage setting) is stored per
bucket and prefix, so accounts sharing a bucket and prefix share it. Use
different prefixes to keep it separate.

## Bucket setup

The bucket needs a CORS policy that allows the origin scribe is served from:

- Methods: `GET`, `PUT`, `HEAD`, `DELETE`
- Request headers: `Authorization`, `Content-Type`, `If-None-Match`, `Range`,
  `X-Amz-Date`, `X-Amz-Content-Sha256` (and `X-Amz-Security-Token` for session
  credentials)

Create an access key that is limited to this one bucket.

## Security notes

- Everything written to the bucket is ciphertext, as with the hosted server.
- The bucket credentials, including the secret access key, are saved in this
  browser's `localStorage` while signed in — the same place the hosted session
  token and root seed are kept. Signing out removes the secret key; the other
  connection details are kept to prefill the next sign-in.
- Signature and hash-chain checks run in the client. Anyone holding write
  credentials for the bucket can bypass them or delete data, so share the
  credentials only with people you would trust with the whole library.

## Status

- Verified with automated tests against an in-memory fake of the S3 API, and
  by driving a production build in headless Chromium against that fake.
- **Not yet verified against a real provider.** In particular the CORS policy
  above has not been exercised by a real browser preflight.
