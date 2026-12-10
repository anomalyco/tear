import vm from "node:vm";
import { describe, expect, test } from "@jest/globals";
import { wrapSystemSessionForVmRealm } from "../src/environment.ts";
import { createJestDstPreset } from "../src/index.ts";

describe("stock unit project", () => {
  test("runs without TEAR_SHM_PATH or LD_PRELOAD and validates preset option bounds (R4-53)", () => {
    expect(process.env.TEAR_SHM_PATH).toBeUndefined();
    expect(process.env.LD_PRELOAD).toBeUndefined();
    expect(typeof globalThis.dst).toBe("undefined");
    expect(() => createJestDstPreset({ seed: 1n << 64n })).toThrow(RangeError);
    expect(() => createJestDstPreset({ seed: -1n })).toThrow(RangeError);
    expect(() => createJestDstPreset({ epochMs: 1.5 })).toThrow(RangeError);
    expect(() => createJestDstPreset({ epochMs: 18_446_744_073_710 })).toThrow(RangeError);
    expect(() => createJestDstPreset({ epochNs: 1n << 64n })).toThrow(RangeError);
    expect(() => createJestDstPreset({ epochNs: -1n })).toThrow(RangeError);
    expect(() => createJestDstPreset({ seed: "" })).toThrow(RangeError);
    expect(() => createJestDstPreset({ seed: "   " })).toThrow(RangeError);
    expect(() => createJestDstPreset({ epochNs: "" })).toThrow(RangeError);
    expect(() => createJestDstPreset({ epochNs: "   " })).toThrow(RangeError);
  });

  test("wrapSystemSessionForVmRealm remaps act, service, actPending.settled errors into VM realm and runs close() once", async () => {
    const vmContext = vm.createContext({});
    const vmGlobal = vm.runInContext("globalThis", vmContext);
    const VmError = vmGlobal.Error;

    let closeCount = 0;
    let closed = false;
    let rejectPending;
    const settled = new Promise((_res, rej) => {
      rejectPending = rej;
    });
    settled.catch(() => {});

    // Plain object literal of own bound methods, matching openSystemWithController/openComponentWithController.
    const rawSession = {
      async act() {
        throw new Error("act failed in host realm");
      },
      async actPending() {
        return { settled };
      },
      service() {
        return {
          assertNoOpenRequests() {
            throw new Error("open requests remain");
          },
        };
      },
      async close() {
        if (closed) return;
        closed = true;
        closeCount += 1;
      },
    };

    const wrapped = wrapSystemSessionForVmRealm(rawSession, vmGlobal);

    // 1. sys.act() rejection is remapped to vmContext.Error
    let actErr;
    try {
      await wrapped.act("client", {});
    } catch (err) {
      actErr = err;
    }
    expect(actErr).toBeInstanceOf(VmError);
    expect(actErr.message).toContain("act failed in host realm");

    // 2. sys.service(name).assertNoOpenRequests() sync throw is remapped to vmContext.Error
    let svcErr;
    try {
      wrapped.service("llm").assertNoOpenRequests();
    } catch (err) {
      svcErr = err;
    }
    expect(svcErr).toBeInstanceOf(VmError);
    expect(svcErr.message).toContain("open requests remain");

    // 3. sys.actPending().settled rejection is remapped to vmContext.Error
    const pending = await wrapped.actPending("client", {});
    rejectPending(new Error("pending act aborted"));
    let pendingErr;
    try {
      await pending.settled;
    } catch (err) {
      pendingErr = err;
    }
    expect(pendingErr).toBeInstanceOf(VmError);
    expect(pendingErr.message).toContain("pending act aborted");

    // 4. Calling wrapped.close() followed by registered cleanup rawSession.close() executes close() only once
    await wrapped.close();
    await rawSession.close();
    expect(closeCount).toBe(1);
  });
});
