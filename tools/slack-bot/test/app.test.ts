import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";

// @slack/bolt 5 depende de undici 8, que exige Node >= 22.19 (usa zstd do zlib).
const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
const nodeOk = major > 22 ? !(major === 23 || major === 25) || minor >= 8 : major === 22 && minor >= 19;

test("createApp monta os handlers sem conectar ao Slack", { skip: nodeOk ? false : `Node ${process.versions.node} < 22.19 (undici 8)` }, async () => {
  const { createApp } = await import("../src/app.js");
  const cfg = loadConfig({
    SLACK_BOT_TOKEN: "xoxb-fake", SLACK_APP_TOKEN: "xapp-fake",
    ALLOWED_USER_IDS: "U01AAA", ALLOWED_CHANNEL_IDS: "C01AAA", FACTORY_REPO: "/tmp",
  });
  assert.ok(createApp(cfg, async () => ({ ok: true, text: "", denials: [], policyDenials: [] })));
});
