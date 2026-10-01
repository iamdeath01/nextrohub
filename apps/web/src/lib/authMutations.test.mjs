import assert from "node:assert/strict";
import test from "node:test";
import { AuthMutationQueue } from "./authMutations.ts";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("cookie mutations serialize and only the latest requested account is committed", async () => {
  const queue = new AuthMutationQueue();
  const firstResponse = deferred();
  const secondResponse = deferred();
  const starts = [];
  const visibleUsers = [];

  const first = queue.enqueue(async () => { starts.push("first"); return firstResponse.promise; }, value => visibleUsers.push(value));
  const second = queue.enqueue(async () => { starts.push("second"); return secondResponse.promise; }, value => visibleUsers.push(value));
  await Promise.resolve();
  assert.deepEqual(starts, ["first"]);

  firstResponse.resolve("account A");
  await first;
  assert.deepEqual(starts, ["first", "second"]);
  assert.deepEqual(visibleUsers, [], "stale account A must not replace newer requested account B");

  secondResponse.resolve("account B");
  await second;
  assert.deepEqual(visibleUsers, ["account B"]);
});

test("a refresh already in flight is invalidated and reads are skipped while mutations wait", async () => {
  const queue = new AuthMutationQueue();
  const readRevision = queue.captureRead();
  const response = deferred();
  const mutation = queue.enqueue(() => response.promise, () => {});

  assert.equal(queue.isCurrent(readRevision), false);
  assert.equal(queue.captureRead(), null);
  response.resolve(undefined);
  await mutation;
  const nextRead = queue.captureRead();
  assert.equal(queue.isCurrent(nextRead), true);
});

test("a failed queued mutation does not prevent a later logout from clearing auth", async () => {
  const queue = new AuthMutationQueue();
  const failedResponse = deferred();
  const loggedOut = [];
  const failedLogin = queue.enqueue(() => failedResponse.promise, () => {});
  const logout = queue.enqueue(async () => "logged out", value => loggedOut.push(value));
  failedResponse.reject(new Error("network failure"));
  await assert.rejects(failedLogin, /network failure/);
  await logout;
  assert.deepEqual(loggedOut, ["logged out"]);
});

test("a newer failed login reconciles state after an earlier login changed the cookie", async () => {
  const queue = new AuthMutationQueue();
  let cookieUser = "account X";
  let visibleUser = "account X";
  const first = queue.enqueue(async () => {
    cookieUser = "account A";
    return "account A";
  }, value => { visibleUser = value; });
  const second = queue.enqueueWithReconcile(
    async () => { throw new Error("invalid credentials"); },
    value => { visibleUser = value; },
    async () => {
      const revision = queue.captureRead();
      if (queue.isCurrent(revision)) visibleUser = cookieUser;
    },
  );

  await first;
  await assert.rejects(second, /invalid credentials/);
  assert.equal(cookieUser, "account A");
  assert.equal(visibleUser, "account A", "failed newer login must reconcile the successful earlier cookie change");
});
