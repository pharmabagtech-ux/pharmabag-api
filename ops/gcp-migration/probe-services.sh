#!/bin/bash
# Run on the GCP API VM (sudo) during the switch-over pause. Checks that the
# OTP SMS gateway (Nimbus) and the GST service (Masters India) accept calls
# from this server. Nobody is messaged: the SMS check uses an invalid number.
# Prints only status words, never credentials or tokens.
set -uo pipefail
cd /home/ubuntu/pharmabag-api
sudo -u ubuntu SKIP_GST="${SKIP_GST:-0}" node -e '
require("dotenv").config();
const axios = require("axios");
const e = process.env;
const short = v => JSON.stringify(v ?? "").replace(/"?access_token"?\s*:\s*"[^"]*"/g, "access_token:<hidden>").slice(0, 160);
(async () => {
  try {
    const r = await axios.get(e.NIMBUS_API_URL || "http://nimbusit.biz/api/SmsApi/SendSingleApi", { timeout: 15000, params: {
      UserID: e.NIMBUS_USER, Password: e.NIMBUS_PASSWORD || e.NIMBUS_KEY, SenderID: e.NIMBUS_SENDER || "PHABAG",
      Phno: "910000000000", Msg: (e.NIMBUS_OTP_MESSAGE || "Use OTP {#var#} to login to your Pharmabag account").replace("{#var#}", "000000"),
      EntityID: e.NIMBUS_ENTITY_ID, TemplateID: e.NIMBUS_TEMPLATE_ID || "1707164786061344379" } });
    console.log("OTP gateway (Nimbus): HTTP " + r.status + " -> " + short(r.data));
  } catch (x) { console.log("OTP gateway (Nimbus): FAILED " + (x.response?.status || "") + " " + short(x.response?.data || x.message)); }
  if (e.SKIP_GST === "1") { console.log("GST service (Masters India): skipped"); return; }
  try {
    const r = await axios.post("https://commonapi.mastersindia.co/oauth/access_token", {
      username: e.MASTERS_INDIA_USERNAME, password: e.MASTERS_INDIA_PASSWORD, client_id: e.MASTERS_INDIA_CLIENT_ID,
      client_secret: e.MASTERS_INDIA_CLIENT_SECRET, grant_type: "password" }, { timeout: 15000 });
    console.log("GST service (Masters India): HTTP " + r.status + " token " + (r.data?.access_token ? "ISSUED" : "MISSING " + short(r.data)));
  } catch (x) { console.log("GST service (Masters India): FAILED " + (x.response?.status || "") + " " + short(x.response?.data || x.message)); }
})();'
