import assert from "node:assert/strict";
import test from "node:test";

import { installCrashGuards } from "./crash-guards";

function fakeLog() {
  const errors: string[] = [];
  return {
    log: {
      info: () => undefined,
      warn: () => undefined,
      error: (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      },
    },
    errors,
  };
}

test("installCrashGuards registers process handlers and removes them on dispose", () => {
  const before = process.listenerCount("uncaughtException");
  const beforeRejections = process.listenerCount("unhandledRejection");

  const dispose = installCrashGuards(fakeLog().log);
  assert.equal(process.listenerCount("uncaughtException"), before + 1);
  assert.equal(process.listenerCount("unhandledRejection"), beforeRejections + 1);

  dispose();
  assert.equal(process.listenerCount("uncaughtException"), before);
  assert.equal(process.listenerCount("unhandledRejection"), beforeRejections);
});

test("process crash guards contain failures without logging attacker-controlled details", () => {
  const { log, errors } = fakeLog();
  const canary = "crash-diagnostic-secret-canary";
  const beforeExceptions = process.listeners("uncaughtException");
  const beforeRejections = process.listeners("unhandledRejection");
  const dispose = installCrashGuards(log);
  try {
    const addedExceptions = process
      .listeners("uncaughtException")
      .filter((handler) => !beforeExceptions.includes(handler));
    const addedRejections = process
      .listeners("unhandledRejection")
      .filter((handler) => !beforeRejections.includes(handler));
    assert.equal(addedExceptions.length, 1);
    assert.equal(addedRejections.length, 1);
    assert.doesNotThrow(() => (addedExceptions[0] as (err: unknown) => void)(new Error(canary)));
    assert.doesNotThrow(() => (addedRejections[0] as (reason: unknown) => void)(canary));
    assert.equal(errors.some((message) => message.includes(canary)), false);
    assert.equal(errors.some((message) => /details were withheld/.test(message)), true);
  } finally {
    dispose();
  }
});
