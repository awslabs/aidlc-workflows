// covers: function:blockingSensorPicks, function:hasBlockingSensorOverrideAuthorization, audit:SENSOR_FAILED
//
// A team's blocking check at the late Code Generation gate under each Guard
// Policy: strict, relaxed and off set with the work, and strict locked in
// team.md (the steps are tests/harness/late-gate-own-breaks.ts). The person's
// Override is taken once, in their own words recorded after their reply, or
// picked at the question in the protocol's order, and the gate settles with it.

import { afterAll, describe, expect, test } from "bun:test";
import {
  BLOCKING,
  checkAsks,
  cleanupLateGateProjects,
  onToDone,
  overrideInOrder,
  overrideInOwnWordsLogged,
  toLateGate,
} from "../harness/late-gate-own-breaks.ts";
import { SCOPE_RUN_TIMEOUT_MS } from "../harness/scope-run.ts";

afterAll(cleanupLateGateProjects);

describe("a team's blocking check at the late Code Generation gate", () => {
  for (const policy of ["strict", "relaxed", "off", "locked"] as const) {
    test(`Guard Policy ${policy}: an Override in own words is taken once and the gate settles with it`, () => {
      const words = toLateGate({ policy });
      expect(JSON.stringify(overrideInOwnWordsLogged(words))).not.toMatch(BLOCKING);
      expect(onToDone(words)).toMatchObject({ kind: "done" });
      expect(checkAsks(words)).toBe(1);
      const inOrder = toLateGate({ policy });
      expect(JSON.stringify(overrideInOrder(inOrder))).not.toMatch(BLOCKING);
      expect(onToDone(inOrder)).toMatchObject({ kind: "done" });
      expect(checkAsks(inOrder)).toBe(1);
    }, SCOPE_RUN_TIMEOUT_MS * 2);
  }
});
