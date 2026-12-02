#!/bin/bash
# Run on the GCP API VM (sudo). Proves the VM's keyless identity can do what
# the API needs: write + copy in the public bucket, write + sign a private
# link in the private bucket. Cleans up its test files.
set -euo pipefail
cd /home/ubuntu/pharmabag-api
sudo -u ubuntu node -e '
const { Storage } = require("@google-cloud/storage");
const s = new Storage();
const pub = s.bucket("pharmabag-assets-de22a5d5"), priv = s.bucket("pharmabag-private-de22a5d5");
(async () => {
  const a = pub.file("healthcheck/gcp-migration.txt"), b = pub.file("healthcheck/gcp-migration-copy.txt");
  await a.save("ok", { resumable: false }); console.log("public write : OK");
  await a.copy(b);                         console.log("public copy  : OK");
  const p = priv.file("healthcheck/gcp-migration.txt");
  await p.save("ok", { resumable: false }); console.log("private write: OK");
  const [url] = await p.getSignedUrl({ version: "v4", action: "read", expires: Date.now() + 60000 });
  const r = await fetch(url);               console.log("signed link  : HTTP " + r.status);
  await Promise.all([a.delete(), b.delete(), p.delete()]); console.log("cleanup      : OK");
})().catch(e => { console.error("STORAGE TEST FAILED: " + e.message); process.exit(1); });'
