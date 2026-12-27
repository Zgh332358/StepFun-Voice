import test from "node:test";
import assert from "node:assert/strict";
import { ApprovalManager } from "./approvals.js";

test("ApprovalManager enforces First-Wins voice resolution and revokes token", () => {
  const updates: Array<string | null> = [];
  const mgr = new ApprovalManager((s) => updates.push(s?.token ?? null));

  const ac = new AbortController();
  let chosen = "";
  const mirrored = mgr.mirror({
    title: "Run bash command?",
    message: "npm run clean",
    options: ["Allow", "Deny"],
    signal: ac.signal,
    choose: (opt) => {
      chosen = opt;
    },
  });

  assert.equal(mirrored.mirrored, true);
  if (!mirrored.mirrored) return;

  const res1 = mgr.resolve(mirrored.summary.token, 0);
  assert.deepEqual(res1, { ok: true, chosenOption: "Allow" });
  assert.equal(chosen, "Allow");
  assert.equal(mgr.getActive(), null);

  // Second attempt with same token must fail
  const res2 = mgr.resolve(mirrored.summary.token, 1);
  assert.deepEqual(res2, { ok: false, reason: "unknown_or_expired" });
  assert.equal(updates.at(-1), null);
});

test("ApprovalManager revokes voice token when terminal aborts first", () => {
  const mgr = new ApprovalManager(() => {});
  const ac = new AbortController();
  const mirrored = mgr.mirror({
    title: "Confirm plan",
    options: ["Approve", "Reject"],
    signal: ac.signal,
    choose: () => {},
  });
  assert.equal(mirrored.mirrored, true);
  if (!mirrored.mirrored) return;

  ac.abort();
  assert.equal(mgr.getActive(), null);
  assert.deepEqual(mgr.resolve(mirrored.summary.token, 0), {
    ok: false,
    reason: "unknown_or_expired",
  });
});

test("ApprovalManager rejects oversized prompts (>8000 chars or >20 options)", () => {
  const mgr = new ApprovalManager(() => {});
  const ac = new AbortController();
  const hugeMsg = mgr.mirror({
    title: "Big diff",
    message: "a".repeat(8001),
    options: ["Yes", "No"],
    signal: ac.signal,
    choose: () => {},
  });
  assert.deepEqual(hugeMsg, { mirrored: false, reason: "too_large" });

  const tooManyOpts = mgr.mirror({
    title: "Many choices",
    options: Array.from({ length: 21 }, (_, i) => `opt_${i}`),
    signal: ac.signal,
    choose: () => {},
  });
  assert.deepEqual(tooManyOpts, { mirrored: false, reason: "too_large" });
});
