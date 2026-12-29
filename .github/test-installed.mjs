import assert from "node:assert/strict";

export default function checkInstalled(_consumer, run, version) {
  const result = JSON.parse(run("putio", "version"));
  assert.equal(result.binary, "putio");
  assert.equal(result.version, version);
}
