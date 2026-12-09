import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllowed, isApprover, parseIdList, type AllowlistConfig } from "../src/allowlist.js";
import { loadConfig } from "../src/config.js";

const cfg: AllowlistConfig = {
  allowedUsers: new Set(["U01AAA", "U01BBB"]),
  allowedChannels: new Set(["C01AAA"]),
  approvers: new Set(),
};

test("parseIdList: separa por vírgula, ignora vazios, valida formato", () => {
  assert.deepEqual([...parseIdList(" U01AAA, ,C01BBB ")], ["U01AAA", "C01BBB"]);
  assert.equal(parseIdList(undefined).size, 0);
  assert.throws(() => parseIdList("U01AAA,hacker"));
});

test("isAllowed exige usuário E canal da lista", () => {
  assert.equal(isAllowed(cfg, "U01AAA", "C01AAA"), true);
  assert.equal(isAllowed(cfg, "U01AAA", "C09ZZZ"), false);
  assert.equal(isAllowed(cfg, "U09ZZZ", "C01AAA"), false);
});

test("isAllowed é fail-closed com listas vazias ou IDs ausentes", () => {
  const empty: AllowlistConfig = { allowedUsers: new Set(), allowedChannels: new Set(), approvers: new Set() };
  assert.equal(isAllowed(empty, "U01AAA", "C01AAA"), false);
  assert.equal(isAllowed(cfg, undefined, "C01AAA"), false);
  assert.equal(isAllowed(cfg, "U01AAA", undefined), false);
});

test("isApprover: sem lista própria usa os usuários permitidos; com lista, só ela", () => {
  assert.equal(isApprover(cfg, "U01BBB", "C01AAA"), true);
  assert.equal(isApprover(cfg, "U01BBB", "C09ZZZ"), false);
  const strict = { ...cfg, approvers: new Set(["U01AAA"]) };
  assert.equal(isApprover(strict, "U01AAA", "C01AAA"), true);
  assert.equal(isApprover(strict, "U01BBB", "C01AAA"), false);
});

test("loadConfig: recusa subir sem allowlist ou com token no formato errado", () => {
  const base = { SLACK_BOT_TOKEN: "xoxb-1", SLACK_APP_TOKEN: "xapp-1", ALLOWED_USER_IDS: "U01AAA", ALLOWED_CHANNEL_IDS: "C01AAA" };
  assert.ok(loadConfig(base).allowedUsers.has("U01AAA"));
  assert.throws(() => loadConfig({ ...base, ALLOWED_USER_IDS: "" }));
  assert.throws(() => loadConfig({ ...base, ALLOWED_CHANNEL_IDS: "" }));
  assert.throws(() => loadConfig({ ...base, SLACK_BOT_TOKEN: "abc" }));
  assert.throws(() => loadConfig({ ...base, SLACK_APP_TOKEN: "" }));
});
