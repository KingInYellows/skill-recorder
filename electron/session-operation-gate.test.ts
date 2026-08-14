import assert from "node:assert/strict";
import test from "node:test";

import { SessionOperationGate } from "./session-operation-gate";

test("session deletion excludes new work across an asynchronous removal", async () => {
  const gate = new SessionOperationGate();
  const id = "20260814-120000-abcdef12";
  assert.equal(gate.beginDeletion(id), true);

  let release!: () => void;
  const removal = new Promise<void>((resolve) => { release = resolve; });
  const deleting = (async () => {
    try {
      await removal;
    } finally {
      gate.endDeletion(id);
    }
  })();

  assert.equal(gate.isDeleting(id), true);
  assert.equal(gate.hasActivity(), true);
  assert.equal(gate.beginOperation(id), false);
  assert.equal(gate.beginDeletion(id), false);
  release();
  await deleting;
  assert.equal(gate.hasActivity(), false);
  assert.equal(gate.beginOperation(id), true);
  assert.equal(gate.hasActivity(), true);
  gate.endOperation(id);
  assert.equal(gate.hasActivity(), false);
});

test("active work prevents deletion until the operation releases", () => {
  const gate = new SessionOperationGate();
  const id = "20260814-120000-fedcba98";
  assert.equal(gate.beginOperation(id), true);
  assert.equal(gate.hasActivity(), true);
  assert.equal(gate.beginDeletion(id), false);
  gate.endOperation(id);
  assert.equal(gate.hasActivity(), false);
  assert.equal(gate.beginDeletion(id), true);
  assert.equal(gate.hasActivity(), true);
  gate.endDeletion(id);
  assert.equal(gate.hasActivity(), false);
});

test("one session operation is exclusive while unrelated sessions may proceed", () => {
  const gate = new SessionOperationGate();
  const first = "20260814-120000-11111111";
  const second = "20260814-120000-22222222";

  assert.equal(gate.beginOperation(first), true);
  assert.equal(gate.beginOperation(first), false);
  assert.equal(gate.beginOperation(second), true);
  assert.equal(gate.beginDeletion(first), false);

  gate.endOperation(first);
  assert.equal(gate.beginOperation(first), true);
  gate.endOperation(first);
  gate.endOperation(second);
  assert.equal(gate.hasActivity(), false);
});

test("an asynchronous operation holds and releases its session lease", async () => {
  const gate = new SessionOperationGate();
  const id = "20260814-120000-33333333";
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });

  const pending = gate.runOperation(id, async () => {
    await hold;
    return "transcribed";
  });
  assert.equal(gate.hasActivity(), true);
  assert.deepEqual(await gate.runOperation(id, async () => "unexpected"), {
    acquired: false,
    reason: "busy",
  });
  assert.equal(gate.beginDeletion(id), false);

  release();
  assert.deepEqual(await pending, { acquired: true, value: "transcribed" });
  assert.equal(gate.hasActivity(), false);

  assert.equal(gate.beginDeletion(id), true);
  assert.deepEqual(await gate.runOperation(id, async () => "unexpected"), {
    acquired: false,
    reason: "deleting",
  });
  gate.endDeletion(id);
});
