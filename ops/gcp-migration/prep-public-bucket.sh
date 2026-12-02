#!/bin/bash
# Run on the GCP API VM (sudo) BEFORE the image bucket is made viewable.
# Existing images are still served from the original S3 bucket (their URLs in
# the database are unchanged), so the new public bucket only needs the folders
# new uploads go to. Everything else - loose top-level files (incl. PDFs) and
# any other folder - is moved into the private bucket under legacy/.
set -euo pipefail
cd /home/ubuntu/pharmabag-api
sudo -u ubuntu node -e '
const { Storage } = require("@google-cloud/storage");
const s = new Storage();
const pub = s.bucket("pharmabag-assets-de22a5d5"), priv = s.bucket("pharmabag-private-de22a5d5");
const KEEP = ["images/", "product-images/", "blog-images/", "banner-images/", "settlement-proofs/"];
(async () => {
  const [files] = await pub.getFiles({ autoPaginate: true });
  const groups = {};
  for (const f of files) { const g = f.name.includes("/") ? f.name.split("/")[0] + "/" : "(top level)"; groups[g] = (groups[g] || 0) + 1; }
  console.log("before: " + JSON.stringify(groups));
  const move = files.filter(f => !KEEP.some(k => f.name.startsWith(k)));
  console.log("keeping public: " + (files.length - move.length) + " | moving to private: " + move.length);
  let done = 0, i = 0;
  const worker = async () => { while (i < move.length) { const f = move[i++]; await f.copy(priv.file("legacy/" + f.name)); await f.delete(); done++; } };
  await Promise.all(Array.from({ length: 24 }, worker));
  const [left] = await pub.getFiles({ autoPaginate: true });
  const bad = left.filter(f => !KEEP.some(k => f.name.startsWith(k))).length;
  console.log("moved: " + done + " | public bucket now: " + left.length + " files, outside allowed folders: " + bad);
  if (bad) process.exit(1);
  console.log("BUCKET_READY");
})().catch(e => { console.error("FAILED: " + e.message); process.exit(1); });'
