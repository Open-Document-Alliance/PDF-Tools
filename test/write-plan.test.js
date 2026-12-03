// The approved-plan checks (server/write-plan.js): nothing outside a form
// call, the plan inside one, and a refusal inside one that has no plan.
import { describe, expect, it } from "vitest";
import {
  assertApprovedOutputs, assertApprovedPacket, assertApprovedSignature, runFormCall, runWithApprovedPlan,
} from "../server/write-plan.js";

const identity = { canonical_path: "/allowed/out.pdf", size_bytes: 10, sha256: "a".repeat(64) };
const replace = { targetPath: "/allowed/out.pdf", overwrite: true, expectedExistingIdentity: identity };
const create = { targetPath: "/allowed/new.pdf", overwrite: false, expectedExistingIdentity: null };
const checks = [
  () => assertApprovedOutputs([replace]),
  () => assertApprovedSignature({ documentSha256: "b".repeat(64), signatureSha256: "c".repeat(64) }),
  () => assertApprovedPacket({ documentSha256: "b".repeat(64) }),
];

describe("approved-plan checks", () => {
  it("do nothing outside a form call", () => {
    for (const check of checks) expect(check).not.toThrow();
  });

  it("refuse every write, signature and packet in a form call that has no plan", () => {
    runFormCall(() => {
      for (const check of checks) expect(check).toThrow(/no approved plan/);
      expect(() => assertApprovedOutputs([create])).toThrow(/no approved plan/);
    });
  });

  it("allow only what the plan names", () => {
    runWithApprovedPlan({ tool: "fill_pdf", replaces: [{ identity }], signature: null, packet: null }, () => {
      expect(() => assertApprovedOutputs([replace, create])).not.toThrow();
      expect(() => assertApprovedOutputs([{ ...replace, expectedExistingIdentity: { ...identity, sha256: "d".repeat(64) } }])).toThrow(/not part of what the person approved/);
      expect(checks[1]).toThrow(/not the one the person confirmed/);
      expect(checks[2]).toThrow(/not the one the person confirmed/);
    });
  });
});
