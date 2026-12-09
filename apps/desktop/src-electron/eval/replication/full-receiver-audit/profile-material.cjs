const assert = require("node:assert/strict");
const fs = require("node:fs");
const crypto = require("node:crypto");
assert(process.env.TAU_AUDIT_SUPPORT, "independent-profile-compiler-not-provided");
const { compileReplicationProfile } = require(process.env.TAU_AUDIT_SUPPORT);
const { hash, definition } = JSON.parse(fs.readFileSync(0, "utf8"));
assert.equal(definition.version, 1);
let fingerprint;
compileReplicationProfile(definition.catalog, definition.policies, async bytes => {
  fingerprint = JSON.parse(Buffer.from(bytes).toString());
  return crypto.createHash("sha256").update(bytes).digest("hex");
})
  .then(profile => {
    assert.equal(profile.hash, hash, "original-profile-definition-hash-mismatch");
    assert(fingerprint);
    process.stdout.write(JSON.stringify({ hash, fingerprint }));
  })
  .catch(error => {
    process.stderr.write(String(error) + "\n");
    process.exitCode = 1;
  });
