const assert = require("node:assert/strict");
const fs = require("node:fs");
const crypto = require("node:crypto");
async function verifyProfileMaterial({ hash, definition, material, cache }, protocol) {
  const {
    compileReplicationProfile,
    canonicalReplicationTable,
    canonicalJson,
    decodeReplicaProfileMaterial,
  } = protocol;
  let fingerprint, names;
  if (definition) {
    assert.equal(definition.version, 1);
    names = definition.catalog.map(table => table.name);
    const profile = await compileReplicationProfile(
      definition.catalog,
      definition.policies,
      async bytes => {
        fingerprint = JSON.parse(Buffer.from(bytes).toString());
        return crypto.createHash("sha256").update(bytes).digest("hex");
      }
    );
    assert.equal(profile.hash, hash, "original-profile-definition-hash-mismatch");
  } else {
    assert(material, "missing-authoritative-profile-material");
    decodeReplicaProfileMaterial(Buffer.from(material), hash);
    const value = JSON.parse(material);
    fingerprint = value.fingerprint;
    names = value.schemaNames;
  }
  assert(fingerprint);
  if (cache) {
    assert.equal(cache.version, 1);
    assert.equal(cache.hash, hash, "profile-cache-hash-differs");
    assert(Array.isArray(cache.tables) && cache.tables.length, "profile-cache-tables-empty");
    assert(
      canonicalJson(cache.tables.map(table => canonicalReplicationTable(table, names))) ===
        canonicalJson(fingerprint.tables),
      "profile-cache-contract-differs"
    );
  }
  return { hash, fingerprint, ...(cache ? { cacheValidated: true } : {}) };
}
module.exports = { verifyProfileMaterial };
if (require.main === module) {
  assert(process.env.TAU_AUDIT_SUPPORT, "independent-profile-compiler-not-provided");
  verifyProfileMaterial(
    JSON.parse(fs.readFileSync(0, "utf8")),
    require(process.env.TAU_AUDIT_SUPPORT)
  )
    .then(result => process.stdout.write(JSON.stringify(result)))
    .catch(error => {
      process.stderr.write(String(error) + "\n");
      process.exitCode = 1;
    });
}
