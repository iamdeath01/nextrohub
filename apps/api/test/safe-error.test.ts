import assert from "node:assert/strict";
import test from "node:test";
import { safeErrorMetadata } from "../src/safe-error.js";

test("safe error metadata never includes messages or arbitrary provider fields", () => {
  const error = Object.assign(new Error("secret provider body"), {
    code: "XX-42\nsecret", statusCode: 502, authorization: "secret token"
  });
  assert.deepEqual(safeErrorMetadata(error), { errorName: "Error", errorStatus: 502, errorCode: "XX-42secret" });
});
