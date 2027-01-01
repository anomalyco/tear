// @tear/browser minimal in-page shim (DETERMINISM.md Gates 1, 3, 4).
// Ambient clocks, timers, rAF, animations, and V8 GC/hashing are natively driven by Ring-2
// chrome-headless-shell CDP VirtualTime + BeginFrame + V8 --predictable/--random-seed.
(function tearShim(cfg) {
  "use strict";
  const W = window;
  if (Object.prototype.hasOwnProperty.call(W, "__tear")) return;
  const topWin = (() => { try { return W.top && W.top.__tear ? W.top : W; } catch { return W; } })();
  const topRoot = (() => {
    try {
      let r = topWin;
      for (let hops = 0; hops < 16 && r.opener && r.opener !== r && r.opener.__tear; hops++) {
        r = r.opener;
        if (r.top && r.top.__tear) r = r.top;
      }
      return r;
    } catch { return topWin; }
  })();
  const isDetWorker = Boolean(topRoot.__tearSpawningWorker);
  if (isDetWorker) W.__tearIsDetWorker = true;
  const define = (o, k, v) => Object.defineProperty(o, k, { value: v, configurable: true, writable: true, enumerable: false });
  const getter = (o, k, g) => Object.defineProperty(o, k, { get: g, configurable: true, enumerable: true });
  const RealDate = W.Date, OrigDateNow = RealDate.now.bind(RealDate), RealURL = W.URL, RealURLSearchParams = W.URLSearchParams, RealBlob = W.Blob, RealFile = W.File;
  const wellFormed = Function.prototype.call.bind(String.prototype.toWellFormed);
  const rawUspToString = Function.prototype.call.bind(RealURLSearchParams.prototype.toString);
  const rawReExec = Function.prototype.call.bind(RegExp.prototype.exec);
  const rawStrSplit = Function.prototype.call.bind(String.prototype.split);
  const rawStrTrim = Function.prototype.call.bind(String.prototype.trim);
  const rawStrLower = Function.prototype.call.bind(String.prototype.toLowerCase);
  const rawStrIncludes = Function.prototype.call.bind(String.prototype.includes);
  const rawStrEndsWith = Function.prototype.call.bind(String.prototype.endsWith);
  const rawStrSlice = Function.prototype.call.bind(String.prototype.slice);
  const rawStrCharCodeAt = Function.prototype.call.bind(String.prototype.charCodeAt);
  const RealTextDecoder = W.TextDecoder, RealUint8Array = W.Uint8Array;
  const rawDecode = Function.prototype.call.bind(RealTextDecoder.prototype.decode);
  const rawEncoding = Function.prototype.call.bind(Object.getOwnPropertyDescriptor(RealTextDecoder.prototype, "encoding").get);
  const rawSetBytes = Function.prototype.call.bind(RealUint8Array.prototype.set);
  const [rawBuffer, rawByteOffset, rawByteLength] = ["buffer", "byteOffset", "byteLength"].map((k) => Function.prototype.call.bind(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(RealUint8Array.prototype), k).get));
  const RealDOMParser = W.DOMParser, rawParse = Function.prototype.call.bind(RealDOMParser.prototype.parseFromString);
  const rawQuery = Function.prototype.call.bind(Document.prototype.querySelector), rawGetAttribute = Function.prototype.call.bind(Element.prototype.getAttribute);
  const [rawEtAdd, rawEtRem] = ["addEventListener", "removeEventListener"].map((k) => Function.prototype.call.bind(EventTarget.prototype[k]));
  const reTest = (re, s) => rawReExec(re, s) !== null;
  const reMatchAll = (re, s) => {
    const out = []; re.lastIndex = 0;
    for (let m; (m = rawReExec(re, s)) !== null;) {
      out.push(m);
      if (m[0].length === 0) { if (re.lastIndex >= s.length) break; re.lastIndex++; }
    }
    re.lastIndex = 0;
    return out;
  };
  const reReplace = (re, s, fn) => {
    let out = "", last = 0; re.lastIndex = 0;
    for (let m; (m = rawReExec(re, s)) !== null;) {
      out += rawStrSlice(s, last, m.index) + fn(m);
      last = m.index + m[0].length;
      if (m[0].length === 0) { if (re.lastIndex >= s.length) break; re.lastIndex++; }
    }
    re.lastIndex = 0;
    return out + rawStrSlice(s, last);
  };
  const trimHT = (s) => {
    let a = 0, b = s.length;
    while (a < b && (rawStrCharCodeAt(s, a) === 32 || rawStrCharCodeAt(s, a) === 9)) a++;
    while (b > a && (rawStrCharCodeAt(s, b - 1) === 32 || rawStrCharCodeAt(s, b - 1) === 9)) b--;
    return rawStrSlice(s, a, b);
  };
  const uspText = (body) => { try { return wellFormed(rawUspToString(body)); } catch { return wellFormed(String(body.toString())); } };
  const RealHeaders = W.Headers, RealRequest = W.Request, RealResponse = W.Response, RealXHR = W.XMLHttpRequest;
  const RealReadableStream = W.ReadableStream, rawFetch = W.fetch.bind(W), rawSetTimeout = W.setTimeout.bind(W), enc = new TextEncoder(), dec = new TextDecoder();
  const objTag = Function.prototype.call.bind(Object.prototype.toString), rawIsView = ArrayBuffer.isView, rawApply = Reflect.apply;
  const isCrossRequest = (v) => v instanceof RealRequest || (v != null && typeof v === "object" && objTag(v) === "[object Request]");
  const isCrossFormData = (v) => (typeof FormData === "function" && v instanceof FormData) || (v != null && typeof v === "object" && objTag(v) === "[object FormData]");
  const isCrossURL = (v) => v instanceof RealURL || (v != null && typeof v === "object" && objTag(v) === "[object URL]");
  const isCrossURLSearchParams = (v) => (typeof URLSearchParams === "function" && v instanceof URLSearchParams) || (v != null && typeof v === "object" && objTag(v) === "[object URLSearchParams]");
  const isCrossBlob = (v) => v instanceof RealBlob || (v != null && typeof v === "object" && (objTag(v) === "[object Blob]" || objTag(v) === "[object File]"));
  const isCrossArrayBuffer = (v) => v instanceof ArrayBuffer || (v != null && typeof v === "object" && objTag(v) === "[object ArrayBuffer]");
  const isCrossDocument = (v) => v != null && typeof v === "object" && reTest(/^\[object (HTML|XML)?Document\]$/, objTag(v));
  const isCrossReadableStream = (v) => v instanceof RealReadableStream || (v != null && typeof v === "object" && objTag(v) === "[object ReadableStream]");
  const origSchedulerPostTask = W.scheduler && typeof W.scheduler.postTask === "function" ? W.scheduler.postTask.bind(W.scheduler) : null;
  const origStructuredClone = typeof W.structuredClone === "function" ? W.structuredClone.bind(W) : null;
  W.__tearOrigStructuredClone = origStructuredClone;
  const origWinPostMessage = typeof W.postMessage === "function" ? W.postMessage : null;
  const realUUID = W.crypto && typeof W.crypto.randomUUID === "function" ? W.crypto.randomUUID.bind(W.crypto) : null;
  const blobMap = (topWin.__tearBlobMap = topWin.__tearBlobMap || new Map());
  const blobRevMap = (topWin.__tearBlobRevMap = topWin.__tearBlobRevMap || new Map());
  const blobPins = (topWin.__tearBlobPins = topWin.__tearBlobPins || new Map());
  const resolveBlobUrl = (u) => {
    if (typeof u === "string") return blobMap.get(u) || u;
    if (isCrossURL(u)) { const r = blobMap.get(u.href); return r ? new RealURL(r) : u; }
    return u;
  };
  const pinBlobUrl = (u) => {
    const r = typeof u === "string" ? blobMap.get(u) : null;
    if (!r) return null;
    let entry = blobPins.get(u);
    if (!entry) { entry = { count: 0, revoked: false, real: r, origRevoke: null }; blobPins.set(u, entry); }
    entry.count += 1;
    let released = false;
    return {
      real: r,
      release() {
        if (released) return;
        released = true;
        entry.count -= 1;
        if (entry.count <= 0) {
          blobPins.delete(u);
          if (entry.revoked && entry.origRevoke) entry.origRevoke(entry.real);
        }
      },
    };
  };

  // -----------------------------------------------------------------------------------------------
  // Gate 3 (BoringSSL rdrand & process-once seeding walls): Crypto, SubtleCrypto, Blob URL, FormData.
  function installCryptoSeed(seedNum) {
    if (globalThis.__tearCryptoInstalled) { globalThis.__tearCryptoApi.reseed(seedNum); return globalThis.__tearCryptoApi; }
    globalThis.__tearCryptoInstalled = true;
    let s0 = (seedNum ^ 0x1337c0de) >>> 0, s1 = 0x9e3779b9 >>> 0, s2 = 0x7f4a7c15 >>> 0, s3 = 0x6a09e667 >>> 0;
    const reseed = (n) => { s0 = (n ^ 0x1337c0de) >>> 0; s1 = 0x9e3779b9 >>> 0; s2 = 0x7f4a7c15 >>> 0; s3 = 0x6a09e667 >>> 0; };
    const next32 = () => {
      const m = Math.imul(s1, 5), res = Math.imul(((m << 7) | (m >>> 25)) >>> 0, 9) >>> 0, t = (s1 << 9) >>> 0;
      s2 ^= s0; s3 ^= s1; s1 ^= s2; s0 ^= s3; s2 ^= t; s3 = ((s3 << 11) | (s3 >>> 21)) >>> 0; return res;
    };
    const fillBytes = (u8) => {
      for (let i = 0; i < u8.length; i += 4) { const w = next32(); for (let j = 0; j < 4 && i + j < u8.length; j++) u8[i + j] = (w >>> (8 * j)) & 0xff; }
      return u8;
    };
    const INT_TAGS = new Set(["Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array", "BigInt64Array", "BigUint64Array"]);
    const taProto = Object.getPrototypeOf(Uint8Array.prototype);
    const taTagGet = taProto && Object.getOwnPropertyDescriptor(taProto, Symbol.toStringTag)?.get;
    const isIntTypedArray = (v) => {
      if (!ArrayBuffer.isView(v)) return false;
      const tag = taTagGet ? taTagGet.call(v) : Object.prototype.toString.call(v).slice(8, -1);
      return INT_TAGS.has(tag);
    };
    const detGetRandomValues = (view) => {
      if (!isIntTypedArray(view)) throw new DOMException("The provided ArrayBufferView value is not of an integer type.", "TypeMismatchError");
      if (view.byteLength > 65536) throw new DOMException("QuotaExceededError", "QuotaExceededError");
      fillBytes(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)); return view;
    };
    const detRandomUUID = () => {
      const b = fillBytes(new Uint8Array(16)); b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
      const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
      return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
    };
    // Gate 3 (Process-once seeding wall): warm BrowserContext reuse needs per-trial Math.random.
    Object.defineProperty(globalThis.Math, "random", { value: () => next32() / 4294967296, configurable: true, writable: true });
    if (globalThis.Crypto && globalThis.Crypto.prototype) {
      Object.defineProperty(globalThis.Crypto.prototype, "getRandomValues", { value: detGetRandomValues, configurable: true, writable: true });
      Object.defineProperty(globalThis.Crypto.prototype, "randomUUID", { value: detRandomUUID, configurable: true, writable: true });
    }
    if (globalThis.SubtleCrypto && globalThis.SubtleCrypto.prototype) {
      const SP = globalThis.SubtleCrypto.prototype, origImp = SP.importKey, origExp = SP.exportKey, origSign = SP.sign, origEnc = SP.encrypt, origWrap = SP.wrapKey, origDig = SP.digest;
      const refuseEntropy = (api, detail) => {
        if (typeof globalThis.__tearEscapeTime === "function") globalThis.__tearEscapeTime(api, detail);
        return Promise.reject(new DOMException(api + " is blocked by tear (unhooked-time: " + detail + ")", "NotSupportedError"));
      };
      const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n, P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
      const GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n, GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n, A = P - 3n;
      const mod = (a, m) => ((a % m) + m) % m, privScalars = new WeakMap();
      const modInv = (a, m) => { let r0 = mod(a, m), r1 = m, s0i = 1n, s1i = 0n; while (r1 !== 0n) { const q = r0 / r1; [r0, r1] = [r1, r0 - q * r1]; [s0i, s1i] = [s1i, s0i - q * s1i]; } return mod(s0i, m); };
      const ptAdd = (p, q) => {
        if (!p) return q; if (!q) return p; const [x1, y1] = p, [x2, y2] = q;
        if (x1 === x2) { if (mod(y1 + y2, P) === 0n) return null; const l = mod((3n * x1 * x1 + A) * modInv(2n * y1, P), P), x3 = mod(l * l - 2n * x1, P); return [x3, mod(l * (x1 - x3) - y1, P)]; }
        const l = mod((y2 - y1) * modInv(x2 - x1, P), P), x3 = mod(l * l - x1 - x2, P); return [x3, mod(l * (x1 - x3) - y1, P)];
      };
      const ptMul = (k, p) => { let r = null, a = p; while (k > 0n) { if (k & 1n) r = ptAdd(r, a); a = ptAdd(a, a); k >>= 1n; } return r; };
      const bigU8 = (n, l = 32) => { const o = new Uint8Array(l); for (let i = l - 1; i >= 0; i--) { o[i] = Number(n & 0xffn); n >>= 8n; } return o; };
      const u8Big = (u) => { let a = 0n; for (let i = 0; i < u.length; i++) a = (a << 8n) | BigInt(u[i]); return a; };
      const b64u = (u) => btoa(String.fromCharCode(...u)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const jwkDToBig = (dStr) => {
        const pad = dStr.replace(/-/g, "+").replace(/_/g, "/");
        return u8Big(Uint8Array.from(atob(pad + "=".repeat((4 - (pad.length % 4)) % 4)), (c) => c.charCodeAt(0)));
      };
      const algName = (a) => String((typeof a === "string" ? a : a && a.name) || "");
      Object.defineProperty(SP, "importKey", { configurable: true, writable: true, value: async function importKey(fmt, kd, alg, ext, uses) {
        const key = await origImp.call(this, fmt, kd, alg, ext, uses), nm = algName(alg).toUpperCase();
        if (nm === "ECDSA" && fmt === "jwk" && kd && kd.d && kd.crv === "P-256") {
          privScalars.set(key, jwkDToBig(kd.d));
        } else if (nm === "ECDSA" && fmt === "pkcs8" && alg && alg.namedCurve === "P-256") {
          try {
            const tmp = await origImp.call(this, "pkcs8", kd, alg, true, uses);
            const jwk = await origExp.call(this, "jwk", tmp);
            if (jwk && jwk.d) privScalars.set(key, jwkDToBig(jwk.d));
          } catch {}
        }
        return key;
      } });
      Object.defineProperty(SP, "generateKey", { configurable: true, writable: true, value: async function generateKey(alg, ext, uses) {
        const rawNm = algName(alg), nm = rawNm.toUpperCase();
        if (nm === "AES-GCM" || nm === "AES-CBC" || nm === "AES-CTR" || nm === "AES-KW") return origImp.call(this, "raw", fillBytes(new Uint8Array((alg.length || 256) >> 3)), alg, ext, uses);
        if (nm === "HMAC") return origImp.call(this, "raw", fillBytes(new Uint8Array(alg.length ? (alg.length >> 3) : 64)), alg, ext, uses);
        if (nm === "ED25519") {
          const pk = new Uint8Array(48); pk.set([0x30,0x2e,0x02,0x01,0x00,0x30,0x05,0x06,0x03,0x2b,0x65,0x70,0x04,0x22,0x04,0x20], 0); pk.set(fillBytes(new Uint8Array(32)), 16);
          const pu = uses.filter((u) => u === "sign"), vu = uses.filter((u) => u === "verify");
          const tp = await origImp.call(this, "pkcs8", pk, { name: "Ed25519" }, true, pu), jwk = await origExp.call(this, "jwk", tp);
          const privateKey = ext ? tp : await origImp.call(this, "pkcs8", pk, { name: "Ed25519" }, false, pu);
          delete jwk.d; jwk.key_ops = vu;
          return { privateKey, publicKey: await origImp.call(this, "jwk", jwk, { name: "Ed25519" }, true, vu) };
        }
        if ((nm === "ECDSA" || nm === "ECDH") && alg && alg.namedCurve === "P-256") {
          const d = (u8Big(fillBytes(new Uint8Array(32))) % (N - 1n)) + 1n, Q = ptMul(d, [GX, GY]);
          const pubJ = { kty: "EC", crv: "P-256", x: b64u(bigU8(Q[0])), y: b64u(bigU8(Q[1])), ext: true };
          const pu = uses.filter((u) => u === "sign" || u === "deriveKey" || u === "deriveBits"), vu = uses.filter((u) => u === "verify");
          const privateKey = await origImp.call(this, "jwk", { ...pubJ, d: b64u(bigU8(d)) }, alg, ext, pu);
          privScalars.set(privateKey, d);
          return { privateKey, publicKey: await origImp.call(this, "jwk", pubJ, alg, true, vu) };
        }
        // Gate 4: never fall through to BoringSSL rdrand for unshimmed algorithms (RSA-*, P-384/P-521, X25519).
        const curve = alg && alg.namedCurve ? "/" + alg.namedCurve : "";
        return refuseEntropy("crypto.subtle.generateKey(" + rawNm + curve + ")", "draws unseeded BoringSSL rdrand entropy");
      } });
      Object.defineProperty(SP, "sign", { configurable: true, writable: true, value: async function sign(alg, key, data) {
        const nm = algName(alg).toUpperCase(), keyNm = algName(key && key.algorithm).toUpperCase();
        if (nm === "ECDSA" || keyNm === "ECDSA") {
          if (privScalars.has(key)) {
            const d = privScalars.get(key), h = typeof alg.hash === "string" ? alg.hash : alg.hash.name;
            // FIPS 186-4 / WebCrypto P-256: leftmost bitlen(N)=256 bits (32 bytes) for SHA-384/SHA-512.
            const dig = new Uint8Array(await origDig.call(this, h, data));
            const z = u8Big(dig.length > 32 ? dig.subarray(0, 32) : dig) % N;
            for (;;) {
              const k = (u8Big(fillBytes(new Uint8Array(32))) % (N - 1n)) + 1n;
              const R = ptMul(k, [GX, GY]), r = mod(R[0], N);
              if (r === 0n) continue;
              const s = mod(modInv(k, N) * (z + r * d), N);
              if (s === 0n) continue;
              const sig = new Uint8Array(64);
              sig.set(bigU8(r), 0); sig.set(bigU8(s), 32); return sig.buffer;
            }
          }
          const curve = key && key.algorithm && key.algorithm.namedCurve ? "/" + key.algorithm.namedCurve : "";
          return refuseEntropy("crypto.subtle.sign(ECDSA" + curve + ")", "draws unseeded BoringSSL rdrand nonce");
        }
        if (nm === "RSA-PSS" || keyNm === "RSA-PSS") return refuseEntropy("crypto.subtle.sign(RSA-PSS)", "draws unseeded BoringSSL rdrand salt");
        return origSign.call(this, alg, key, data);
      } });
      Object.defineProperty(SP, "encrypt", { configurable: true, writable: true, value: async function encrypt(alg, key, data) {
        const nm = algName(alg).toUpperCase(), keyNm = algName(key && key.algorithm).toUpperCase();
        if (nm === "RSA-OAEP" || keyNm === "RSA-OAEP") return refuseEntropy("crypto.subtle.encrypt(RSA-OAEP)", "draws unseeded BoringSSL rdrand OAEP padding");
        return origEnc.call(this, alg, key, data);
      } });
      if (typeof origWrap === "function") {
        Object.defineProperty(SP, "wrapKey", { configurable: true, writable: true, value: async function wrapKey(fmt, key, wrappingKey, wrapAlgo) {
          const nm = algName(wrapAlgo).toUpperCase(), keyNm = algName(wrappingKey && wrappingKey.algorithm).toUpperCase();
          if (nm === "RSA-OAEP" || keyNm === "RSA-OAEP") return refuseEntropy("crypto.subtle.wrapKey(RSA-OAEP)", "draws unseeded BoringSSL rdrand OAEP padding");
          return origWrap.call(this, fmt, key, wrappingKey, wrapAlgo);
        } });
      }
    }
    if (globalThis.URL && typeof globalThis.URL.createObjectURL === "function") {
      const origC = globalThis.URL.createObjectURL.bind(globalThis.URL), origR = globalThis.URL.revokeObjectURL.bind(globalThis.URL);
      globalThis.URL.createObjectURL = (obj) => {
        const real = origC(obj), org = globalThis.location && globalThis.location.origin && globalThis.location.origin !== "null" ? globalThis.location.origin : cfg.appOrigin;
        const virt = "blob:" + org + "/" + detRandomUUID(); blobMap.set(virt, real); blobRevMap.set(real, virt); return virt;
      };
      // Keep blobRevMap entry after revokeObjectURL so existing Request/Response/clone().url never leak the real UUID.
      // Defer underlying origR(r) if a DetWorker/DetSharedWorker pinned the blob URL during boot.
      globalThis.URL.revokeObjectURL = (u) => {
        const r = blobMap.get(u);
        if (r) {
          blobMap.delete(u);
          const pin = blobPins.get(u);
          if (pin && pin.count > 0) { pin.revoked = true; pin.origRevoke = origR; }
          else origR(r);
        } else origR(u);
      };
    }
    if (globalThis.Response && globalThis.Response.prototype) {
      const origResUrl = Object.getOwnPropertyDescriptor(globalThis.Response.prototype, "url");
      if (origResUrl && origResUrl.get) {
        const rawResUrl = Function.prototype.call.bind(origResUrl.get);
        Object.defineProperty(globalThis.Response.prototype, "url", { configurable: true, enumerable: true, get() { const u = rawResUrl(this); return blobRevMap.get(u) || u; } });
      }
    }
    if (globalThis.Request && globalThis.Request.prototype) {
      const origReqUrl = Object.getOwnPropertyDescriptor(globalThis.Request.prototype, "url");
      if (origReqUrl && origReqUrl.get) {
        const rawReqUrl = Function.prototype.call.bind(origReqUrl.get);
        Object.defineProperty(globalThis.Request.prototype, "url", { configurable: true, enumerable: true, get() { const u = rawReqUrl(this); return blobRevMap.get(u) || u; } });
      }
    }
    const BCHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", RB = globalThis.Blob, RH = globalThis.Headers, te = new TextEncoder();
    const escName = (s) => String(s).replace(/\r\n|\r|\n/g, "%0D%0A").replace(/"/g, "%22");
    const escFile = (s) => String(s).replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");
    const encodeFD = (fd) => {
      let b = "----WebKitFormBoundary"; for (let i = 0; i < 16; i++) b += BCHARS[next32() % BCHARS.length];
      const parts = [];
      for (const [k, v] of fd.entries()) {
        const d = "--" + b + "\r\nContent-Disposition: form-data; name=\"" + escName(k) + "\"";
        if (typeof v === "string") parts.push(te.encode(d + "\r\n\r\n" + v.replace(/\r\n|\r|\n/g, "\r\n") + "\r\n"));
        else parts.push(te.encode(d + "; filename=\"" + escFile(v.name) + "\"\r\nContent-Type: " + (v.type || "application/octet-stream") + "\r\n\r\n"), v, te.encode("\r\n"));
      }
      parts.push(te.encode("--" + b + "--\r\n"));
      return { blob: new RB(parts), ct: "multipart/form-data; boundary=" + b };
    };
    if (globalThis.Response) {
      const RR = globalThis.Response;
      globalThis.Response = new Proxy(RR, { construct(t, a, nt) {
        if (isCrossFormData(a[0])) {
          const e = encodeFD(a[0]), init = Object.assign({}, a[1] || {}), h = new RH(init.headers);
          if (!h.has("content-type")) h.set("content-type", e.ct); init.headers = h;
          return Reflect.construct(t, [e.blob, init], nt);
        }
        return Reflect.construct(t, a, nt);
      } });
    }
    if (globalThis.Request) {
      const RQ = globalThis.Request;
      globalThis.Request = new Proxy(RQ, { construct(t, a, nt) {
        const u0 = resolveBlobUrl(a[0]);
        if (a[1] && isCrossFormData(a[1].body)) {
          const e = encodeFD(a[1].body), init = Object.assign({}, a[1], { body: e.blob }), h = new RH(a[1].headers);
          if (!h.has("content-type")) h.set("content-type", e.ct); init.headers = h;
          return Reflect.construct(t, [u0, init], nt);
        }
        return Reflect.construct(t, u0 === a[0] ? a : [u0, ...a.slice(1)], nt);
      } });
    }
    return (globalThis.__tearCryptoApi = { next32, reseed, detRandomUUID, encodeFD, resolveBlob: resolveBlobUrl });
  }
  W.__tearInitCryptoSeed = installCryptoSeed;

  // Per-document seed (skip incrementing __tearDocSeq for hidden DetWorker iframes).
  const hashStr = (s, init) => { let h = init >>> 0; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0; return h; };
  const docIdx = isDetWorker ? 0 : (topRoot.__tearDocSeq = (topRoot.__tearDocSeq || 0) + 1);
  let seedBase = hashStr(cfg.node + ":" + cfg.seed + ":" + docIdx + ":" + W.location.pathname, 0x811c9dc5);
  const cryptoApi = installCryptoSeed(seedBase);
  W.__tearDocSeed = (seq) => { delete W.__tearDocSeed; seedBase = hashStr(cfg.node + ":" + cfg.seed + ":doc" + seq, 0x811c9dc5); cryptoApi.reseed(seedBase); };
  W.__tearSetWorkerSeed = (s) => { seedBase = s >>> 0; cryptoApi.reseed(seedBase); };
  const DOC = realUUID ? realUUID() : cryptoApi.detRandomUUID();

  // Reporting to host via __tear_send binding (delegate from DetWorker realms to topWin so took() syncs).
  let sent = 0, activity = 0, leaving = null;
  function report(item) {
    if (leaving !== null && leaving === W.document) return;
    if (isDetWorker && topWin !== W && typeof topWin.__tearReport === "function") {
      topWin.__tearReport(item);
      return;
    }
    sent += 1; activity += 1; item.pseq = sent; item.doc = DOC;
    const b = W.__tear_send || (topWin && topWin.__tear_send);
    if (typeof b === "function") b(JSON.stringify(item));
  }
  W.__tearReport = report;
  const escape = (api, destination) => report({ t: "escape", kind: "unhooked-traffic", api, destination });
  const escapeTime = (api, destination) => report({ t: "escape", kind: "unhooked-time", api, destination });
  const escapeWebGpu = () => report({ t: "escape", kind: "webgpu-refused", api: "WebGPU", destination: "navigator.gpu" });
  W.__tearEscapeTime = escapeTime;
  const failure = (err) => report({ t: "error", message: err && typeof err === "object" && "message" in err ? String(err.message) : String(err), stack: err && typeof err === "object" && "stack" in err ? String(err.stack) : "" });
  W.__tearFail = failure;
  // Defer DetWorker error/rejection escalation to a macrotask (after all listeners on the event
  // have run, since HTML performs a microtask checkpoint after each individual listener) while
  // tracking pendingWork so advance() drains it in the exact same turn.
  const deferWorkerCheck = (fn) => {
    const defer = (topWin && topWin.__tearDefer) || W.__tearDefer;
    if (defer) defer(fn);
    else rawSetTimeout(fn, 0);
  };
  W.addEventListener("error", (ev) => {
    if (W.__tearIsDetWorker) {
      if (W.__tearHandlingSyncError) return;
      deferWorkerCheck(() => {
        if (ev.defaultPrevented) return;
        const err = ev.error != null ? ev.error : new Error(String(ev.message || "Worker error"));
        if (typeof W.__tearWorkerErrorHandler === "function") W.__tearWorkerErrorHandler(err, ev.message, ev.filename, ev.lineno, ev.colno);
        else failure(err);
      });
      return;
    }
    failure(ev.error != null ? ev.error : ev.message);
  });
  W.addEventListener("unhandledrejection", (ev) => {
    if (W.__tearIsDetWorker) {
      deferWorkerCheck(() => {
        if (ev.defaultPrevented) return;
        if (typeof W.__tearWorkerErrorHandler === "function") W.__tearWorkerErrorHandler(ev.reason, String(ev.reason && ev.reason.message || ev.reason));
        else failure(ev.reason);
      });
      return;
    }
    failure(ev.reason);
  });
  W.addEventListener("pagehide", () => { leaving = W.document; });

  // -----------------------------------------------------------------------------------------------
  // Gate 3 (Blink TimeClamper +-0.1ms, COOP timeOrigin, macOS BeginFrameControl, Blink drift gate).
  const T0_NS = BigInt(cfg.nowNs), T0 = Number(T0_NS / 1000000n), NS_PER_MS = 1000000n;
  const initClock = (() => {
    const rawNow = Math.floor(OrigDateNow());
    try {
      if (W.opener && W.opener.__tear) {
        const src = W.opener.__tear;
        const st = typeof src.clockState === "function" ? src.clockState() : null;
        const ceil = typeof src.ceiling === "function" ? src.ceiling() : null;
        if (st && st.pinned !== null) {
          const pMs = Number(BigInt(st.pinned) / NS_PER_MS);
          return { pinned: st.pinned, unpinBaseVirtualMs: pMs, unpinBaseRawMs: rawNow, allowedMs: ceil ? ceil.allowedMs : pMs, inAct: ceil ? Boolean(ceil.inAct) : false };
        }
        if (st) {
          const curMsVal = typeof src.curNs === "function" ? Number(BigInt(src.curNs()) / NS_PER_MS) : st.unpinBaseVirtualMs;
          return { pinned: null, unpinBaseVirtualMs: curMsVal, unpinBaseRawMs: rawNow, allowedMs: ceil ? ceil.allowedMs : curMsVal, inAct: ceil ? Boolean(ceil.inAct) : false };
        }
        const p = src.pinned ? src.pinned() : null;
        const pMs = p !== null ? Number(BigInt(p) / NS_PER_MS) : T0;
        return { pinned: p !== null ? p : T0_NS.toString(), unpinBaseVirtualMs: pMs, unpinBaseRawMs: rawNow, allowedMs: ceil ? ceil.allowedMs : pMs, inAct: ceil ? Boolean(ceil.inAct) : false };
      }
      if (topWin !== W && topWin.__tear) {
        const src = topWin.__tear;
        const st = typeof src.clockState === "function" ? src.clockState() : null;
        const ceil = typeof src.ceiling === "function" ? src.ceiling() : null;
        if (st) {
          const baseMs = st.pinned !== null ? Number(BigInt(st.pinned) / NS_PER_MS) : st.unpinBaseVirtualMs;
          return {
            pinned: st.pinned,
            unpinBaseVirtualMs: st.unpinBaseVirtualMs,
            unpinBaseRawMs: st.unpinBaseRawMs,
            allowedMs: ceil ? ceil.allowedMs : baseMs,
            inAct: ceil ? Boolean(ceil.inAct) : false,
          };
        }
        const p = src.pinned ? src.pinned() : null;
        const pMs = p !== null ? Number(BigInt(p) / NS_PER_MS) : T0;
        return { pinned: p !== null ? p : T0_NS.toString(), unpinBaseVirtualMs: pMs, unpinBaseRawMs: rawNow, allowedMs: ceil ? ceil.allowedMs : pMs, inAct: ceil ? Boolean(ceil.inAct) : false };
      }
    } catch {}
    return { pinned: T0_NS.toString(), unpinBaseVirtualMs: T0, unpinBaseRawMs: rawNow, allowedMs: T0, inAct: false };
  })();
  let pinnedNs = initClock.pinned !== null ? BigInt(initClock.pinned) : null;
  let unpinBaseVirtualMs = initClock.unpinBaseVirtualMs;
  let unpinBaseRawMs = initClock.unpinBaseRawMs;
  let cbPinNs = null;
  let allowedMs = initClock.allowedMs;
  let inAct = initClock.inAct;
  const curNs = () => {
    if (cbPinNs !== null) return cbPinNs;
    if (isDetWorker && topWin !== W && topWin.__tear) return BigInt(topWin.__tear.curNs());
    if (pinnedNs !== null) return pinnedNs;
    return BigInt(unpinBaseVirtualMs) * NS_PER_MS;
  };
  const curMs = () => Number(curNs() / NS_PER_MS);
  const vNow = () => Number(curNs() - T0_NS) / 1e6;
  const getCeiling = () => (isDetWorker && topWin !== W && topWin.__tear ? topWin.__tear.ceiling() : { allowedMs, inAct });

  const PatchedDate = new Proxy(RealDate, {
    construct(t, args, nt) { return args.length === 0 ? Reflect.construct(t, [curMs()], nt) : Reflect.construct(t, args, nt); },
    apply() { return new RealDate(curMs()).toString(); },
  });
  define(PatchedDate, "now", () => curMs());
  define(RealDate.prototype, "constructor", PatchedDate);
  W.Date = PatchedDate;
  if (RealFile) {
    W.File = new Proxy(RealFile, {
      construct(t, args, nt) {
        const opts = args[2];
        if (!opts || opts.lastModified === undefined) {
          return Reflect.construct(t, [args[0], args[1], Object.assign({}, opts || {}, { lastModified: curMs() })], nt);
        }
        return Reflect.construct(t, args, nt);
      },
    });
  }
  if (W.Document && W.Document.prototype) {
    const origLastMod = Object.getOwnPropertyDescriptor(W.Document.prototype, "lastModified");
    const pad2 = (n) => (n < 10 ? "0" + n : String(n));
    const pad4 = (n) => String(n).padStart(4, "0");
    getter(W.Document.prototype, "lastModified", function lastModified() {
      if (origLastMod && origLastMod.get) origLastMod.get.call(this);
      const d = new RealDate(curMs());
      return (
        pad2(d.getUTCMonth() + 1) + "/" +
        pad2(d.getUTCDate()) + "/" +
        pad4(d.getUTCFullYear()) + " " +
        pad2(d.getUTCHours()) + ":" +
        pad2(d.getUTCMinutes()) + ":" +
        pad2(d.getUTCSeconds())
      );
    });
  }
  getter(Performance.prototype, "timeOrigin", () => T0);
  define(Performance.prototype, "now", () => vNow());
  const origMark = Performance.prototype.mark, origMeasure = Performance.prototype.measure;
  define(Performance.prototype, "mark", function mark(name, opts) {
    if (arguments.length < 1) return origMark.call(this);
    if (opts !== undefined && (opts === null || typeof opts !== "object")) return origMark.call(this, name, opts);
    const o = opts ? Object.assign({}, opts) : {}; if (o.startTime === undefined) o.startTime = vNow();
    return origMark.call(this, name, o);
  });
  define(Performance.prototype, "measure", function measure(name, s, e) {
    if (arguments.length < 1) return origMeasure.call(this);
    if (s === undefined || s === null || typeof s === "string") {
      const o = {}; if (typeof s === "string") o.start = s; o.end = e !== undefined ? e : vNow();
      return origMeasure.call(this, name, o);
    }
    if (typeof s === "object" && s.end === undefined && s.duration === undefined) {
      const hasStart = s.start !== undefined;
      if (hasStart || Object.keys(s).length === 0) return origMeasure.call(this, name, Object.assign({}, s, { end: vNow() }));
    }
    return origMeasure.call(this, name, s);
  });
  const sortPerfEntries = (list) => {
    if (!Array.isArray(list) || list.length <= 1) return list;
    return list.sort((a, b) => {
      const sa = a.startTime, sb = b.startTime;
      if (sa !== sb) return sa - sb;
      const na = String(a.name || ""), nb = String(b.name || "");
      if (na < nb) return -1;
      if (na > nb) return 1;
      const ta = String(a.entryType || ""), tb = String(b.entryType || "");
      if (ta < tb) return -1;
      if (ta > tb) return 1;
      const da = a.duration || 0, db = b.duration || 0;
      if (da !== db) return da - db;
      const ia = String(a.initiatorType || ""), ib = String(b.initiatorType || "");
      if (ia < ib) return -1;
      if (ia > ib) return 1;
      return 0;
    });
  };
  const patchEntryList = (proto) => {
    if (!proto) return;
    for (const m of ["getEntries", "getEntriesByType", "getEntriesByName"]) {
      const orig = proto[m];
      if (typeof orig === "function") {
        define(proto, m, function () { return sortPerfEntries(orig.apply(this, arguments)); });
      }
    }
  };
  patchEntryList(Performance.prototype);
  if (W.PerformanceObserverEntryList && W.PerformanceObserverEntryList.prototype) {
    patchEntryList(W.PerformanceObserverEntryList.prototype);
  }
  // Gate 3 (Blink wall-clock Resource/Navigation timing & browser-global navigationId):
  // normalize all non-mark/measure PerformanceEntry getters and toJSON() (incl. PerformanceObserver).
  if (W.PerformanceEntry) {
    const RES_TIMING_FIELDS = [
      "workerStart", "redirectStart", "redirectEnd", "fetchStart",
      "domainLookupStart", "domainLookupEnd", "connectStart", "connectEnd",
      "secureConnectionStart", "requestStart", "firstInterimResponseStart",
      "finalResponseHeadersStart", "responseStart", "responseEnd",
      "workerRouterEvaluationStart", "workerCacheLookupStart",
    ];
    const NAV_TIMING_FIELDS = [
      "unloadEventStart", "unloadEventEnd", "domInteractive",
      "domContentLoadedEventStart", "domContentLoadedEventEnd", "domComplete",
      "loadEventStart", "loadEventEnd", "activationStart", "criticalCHRestart",
    ];
    const ALL_TIMING_FIELDS = RES_TIMING_FIELDS.concat(NAV_TIMING_FIELDS);
    const origStart = Object.getOwnPropertyDescriptor(PerformanceEntry.prototype, "startTime");
    const origDur = Object.getOwnPropertyDescriptor(PerformanceEntry.prototype, "duration");
    if (origStart && origStart.get) {
      getter(PerformanceEntry.prototype, "startTime", function startTime() {
        if (this.entryType === "mark" || this.entryType === "measure") return origStart.get.call(this);
        return 0;
      });
    }
    if (origDur && origDur.get) {
      getter(PerformanceEntry.prototype, "duration", function duration() {
        if (this.entryType === "mark" || this.entryType === "measure") return origDur.get.call(this);
        return 0;
      });
    }
    if ("navigationId" in PerformanceEntry.prototype) {
      getter(PerformanceEntry.prototype, "navigationId", () => 1);
    }
    if (W.PerformanceResourceTiming && W.PerformanceResourceTiming.prototype) {
      const RP = W.PerformanceResourceTiming.prototype;
      for (const f of RES_TIMING_FIELDS) if (f in RP) getter(RP, f, () => 0);
      if (Object.prototype.hasOwnProperty.call(RP, "navigationId")) getter(RP, "navigationId", () => 1);
    }
    const DET_CONFIDENCE = { randomizedTriggerRate: 0, value: "high", toJSON() { return { randomizedTriggerRate: 0, value: "high" }; } };
    if (W.PerformanceNavigationTiming && W.PerformanceNavigationTiming.prototype) {
      const NP = W.PerformanceNavigationTiming.prototype;
      for (const f of NAV_TIMING_FIELDS) if (f in NP) getter(NP, f, () => 0);
      if ("confidence" in NP) getter(NP, "confidence", () => DET_CONFIDENCE);
      if (Object.prototype.hasOwnProperty.call(NP, "navigationId")) getter(NP, "navigationId", () => 1);
    }
    const patchToJSON = (proto) => {
      if (!proto || typeof proto.toJSON !== "function") return;
      const orig = proto.toJSON;
      define(proto, "toJSON", function toJSON() {
        const j = orig.call(this);
        if (j && typeof j === "object") {
          if ("navigationId" in j) j.navigationId = 1;
          if ("confidence" in j) j.confidence = { randomizedTriggerRate: 0, value: "high" };
          const isUser = this.entryType === "mark" || this.entryType === "measure";
          if (!isUser) {
            if ("startTime" in j) j.startTime = 0;
            if ("duration" in j) j.duration = 0;
            for (const f of ALL_TIMING_FIELDS) if (f in j) j[f] = 0;
          }
        }
        return j;
      });
    };
    patchToJSON(PerformanceEntry.prototype);
    if (W.PerformanceResourceTiming) patchToJSON(W.PerformanceResourceTiming.prototype);
    if (W.PerformanceNavigationTiming) patchToJSON(W.PerformanceNavigationTiming.prototype);
  }
  if (W.PerformanceTiming && W.PerformanceTiming.prototype) {
    const PTP = W.PerformanceTiming.prototype;
    const LEGACY_T0_FIELDS = [
      "navigationStart", "fetchStart", "domainLookupStart", "domainLookupEnd",
      "connectStart", "connectEnd", "requestStart", "responseStart", "responseEnd",
      "domLoading", "domInteractive", "domContentLoadedEventStart",
      "domContentLoadedEventEnd", "domComplete", "loadEventStart", "loadEventEnd",
    ];
    const LEGACY_ZERO_FIELDS = [
      "unloadEventStart", "unloadEventEnd", "redirectStart", "redirectEnd", "secureConnectionStart",
    ];
    for (const f of LEGACY_T0_FIELDS) if (f in PTP) getter(PTP, f, () => T0);
    for (const f of LEGACY_ZERO_FIELDS) if (f in PTP) getter(PTP, f, () => 0);
    if (typeof PTP.toJSON === "function") {
      const origPTJson = PTP.toJSON;
      define(PTP, "toJSON", function toJSON() {
        const j = origPTJson.call(this);
        if (j && typeof j === "object") {
          for (const f of LEGACY_T0_FIELDS) if (f in j) j[f] = T0;
          for (const f of LEGACY_ZERO_FIELDS) if (f in j) j[f] = 0;
        }
        return j;
      });
    }
  }
  // Gate 3 (Blink advanceBudget 2s cap on huge multi-month virtual jumps): no-arg Intl.DateTimeFormat
  // reads V8 embedder 'now' instead of tear's curMs(), so substitute curMs() when date is omitted.
  if (W.Intl && W.Intl.DateTimeFormat && W.Intl.DateTimeFormat.prototype) {
    const DTF = W.Intl.DateTimeFormat.prototype;
    const origFmtDesc = Object.getOwnPropertyDescriptor(DTF, "format");
    if (origFmtDesc && origFmtDesc.get) {
      const boundCache = new WeakMap();
      Object.defineProperty(DTF, "format", {
        configurable: true,
        enumerable: false,
        get() {
          let fn = boundCache.get(this);
          if (!fn) {
            const origBound = origFmtDesc.get.call(this);
            fn = function format(date) { return origBound(date === undefined ? curMs() : date); };
            boundCache.set(this, fn);
          }
          return fn;
        },
      });
    }
    if (typeof DTF.formatToParts === "function") {
      const origFTP = DTF.formatToParts;
      define(DTF, "formatToParts", function formatToParts(date) { return origFTP.call(this, date === undefined ? curMs() : date); });
    }
  }
  getter(Event.prototype, "timeStamp", () => vNow());
  // Pin DocumentTimeline.prototype.currentTime to exact virtual vNow() (minus originTime if set)
  // so CDP's arbitrary 0..44ms freeze offset never leaks to document.timeline.currentTime or Animation.startTime.
  if (W.DocumentTimeline && W.DocumentTimeline.prototype) {
    const dtOrigins = new WeakMap();
    const OrigDT = W.DocumentTimeline;
    const dtProto = OrigDT.prototype;
    const dtDesc = Object.getOwnPropertyDescriptor(dtProto, "currentTime")
      || (W.AnimationTimeline && W.AnimationTimeline.prototype && Object.getOwnPropertyDescriptor(W.AnimationTimeline.prototype, "currentTime"));
    const origDtGet = dtDesc && typeof dtDesc.get === "function" ? dtDesc.get : null;
    getter(dtProto, "currentTime", function currentTime() {
      if (origDtGet) origDtGet.call(this);
      const origin = dtOrigins.get(this) || 0;
      return vNow() - origin;
    });
    const WrappedDT = function DocumentTimeline(opts) {
      const inst = Reflect.construct(OrigDT, arguments, new.target);
      if (opts && typeof opts === "object" && opts.originTime !== undefined) {
        const o = Number(opts.originTime);
        if (Number.isFinite(o)) dtOrigins.set(inst, o);
      }
      return inst;
    };
    WrappedDT.prototype = dtProto;
    define(dtProto, "constructor", WrappedDT);
    try { Object.setPrototypeOf(WrappedDT, OrigDT); } catch {}
    define(W, "DocumentTimeline", WrappedDT);
  }
  if (W.IntersectionObserverEntry) getter(IntersectionObserverEntry.prototype, "time", () => vNow());
  if (W.Temporal && W.Temporal.Now) {
    const TN = W.Temporal.Now, inst = () => W.Temporal.Instant.fromEpochNanoseconds(curNs());
    define(TN, "instant", function instant() { return inst(); });
    define(TN, "zonedDateTimeISO", function zonedDateTimeISO(tz) { return inst().toZonedDateTimeISO(tz === undefined ? "UTC" : tz); });
    define(TN, "plainDateTimeISO", function plainDateTimeISO(tz) { return TN.zonedDateTimeISO(tz).toPlainDateTime(); });
    define(TN, "plainDateISO", function plainDateISO(tz) { return TN.zonedDateTimeISO(tz).toPlainDate(); });
    define(TN, "plainTimeISO", function plainTimeISO(tz) { return TN.zonedDateTimeISO(tz).toPlainTime(); });
  }
  if (W.Navigator && W.Navigator.prototype) {
    getter(Navigator.prototype, "deviceMemory", () => 8);
    getter(Navigator.prototype, "webdriver", () => false);
  }
  if (W.NetworkInformation && W.NetworkInformation.prototype) {
    const NI = W.NetworkInformation.prototype;
    if ("effectiveType" in NI) getter(NI, "effectiveType", () => "4g");
    if ("downlink" in NI) getter(NI, "downlink", () => 10);
    if ("rtt" in NI) getter(NI, "rtt", () => 50);
    if ("saveData" in NI) getter(NI, "saveData", () => false);
    if ("type" in NI) getter(NI, "type", () => "ethernet");
  }
  if (W.StorageManager && W.StorageManager.prototype && typeof W.StorageManager.prototype.estimate === "function") {
    define(W.StorageManager.prototype, "estimate", () => Promise.resolve({ quota: 1073741824, usage: 0, usageDetails: {} }));
  }

  // SVG SMIL timeline anchoring (virtual T=0) so getCurrentTime() and <animate> are deterministic.
  const svgSmilState = new WeakMap();
  let origSvgSetCurrentTime = null, origSvgPauseAnimations = null, origSvgUnpauseAnimations = null;
  const getSvgSmilState = (svg) => {
    let st = svgSmilState.get(svg);
    if (!st) { st = { offsetSec: 0, paused: false, pausedAtSec: 0 }; svgSmilState.set(svg, st); }
    return st;
  };
  const svgCurrentTimeAt = (svg, nowSec) => {
    const st = getSvgSmilState(svg);
    return st.paused ? st.pausedAtSec : Math.max(0, nowSec + st.offsetSec);
  };
  const parseSmilClockMs = (raw) => {
    if (typeof raw !== "string") return null;
    const s = raw.trim();
    if (!s || s === "indefinite") return null;
    const m = /^([+]?(?:\d+\.?\d*|\.\d+))(ms|s|min|h)?$/i.exec(s);
    if (!m) return null;
    const v = Number(m[1]);
    if (!Number.isFinite(v) || v < 0) return null;
    const u = (m[2] || "s").toLowerCase();
    if (u === "ms") return v;
    if (u === "min") return v * 60000;
    if (u === "h") return v * 3600000;
    return v * 1000;
  };
  const smilCustomEnds = new WeakMap();
  const smilLastSyncedSec = new WeakMap();
  const pruneSmilCustom = (list, nowMs) => {
    let w = 0;
    for (let i = 0; i < list.length; i++) {
      if (list[i] > nowMs + 1e-6) list[w++] = list[i];
    }
    list.length = w;
    return list;
  };
  const toSvgFloat = (t) => {
    if (t <= 0) return 0;
    const f = Math.fround(t);
    return f < t ? Math.fround(t + Math.max(1e-7, t * 1e-7)) : f;
  };
  const syncSvgEl = (svg, nowSec) => {
    if (!origSvgSetCurrentTime) return;
    if (origSvgPauseAnimations) origSvgPauseAnimations.call(svg);
    const t = svgCurrentTimeAt(svg, nowSec);
    if (smilLastSyncedSec.get(svg) === t) return;
    origSvgSetCurrentTime.call(svg, toSvgFloat(t));
    smilLastSyncedSec.set(svg, t);
  };
  const syncAllSvgs = (nowSec) => {
    if (!origSvgSetCurrentTime || !W.document || !W.document.getElementsByTagName) return;
    const svgs = W.document.getElementsByTagName("svg");
    if (svgs.length === 0) return;
    const t = nowSec === undefined ? vNow() / 1000 : nowSec;
    for (let i = 0; i < svgs.length; i++) syncSvgEl(svgs[i], t);
  };
  const ownSoonestSmilMs = (nowMs) => {
    if (!origSvgSetCurrentTime || !W.document || !W.document.getElementsByTagName) return null;
    const svgs = W.document.getElementsByTagName("svg");
    if (svgs.length === 0) return null;
    let min = null;
    for (let i = 0; i < svgs.length; i++) {
      const svg = svgs[i];
      const st = getSvgSmilState(svg);
      if (st.paused) continue;
      const offsetMs = st.offsetSec * 1000;
      const els = svg.querySelectorAll("animate, animateTransform, animateMotion, set");
      for (let j = 0; j < els.length; j++) {
        const el = els[j];
        const dur = parseSmilClockMs(el.getAttribute("dur"));
        if (dur === null || dur <= 0) continue;
        const beginAttr = el.getAttribute("begin");
        if (beginAttr === null || beginAttr.trim() !== "indefinite") {
          const parts = (beginAttr === null ? "0s" : beginAttr).split(";");
          for (let k = 0; k < parts.length; k++) {
            const b = parseSmilClockMs(parts[k]);
            if (b === null) continue;
            const bVirtual = b - offsetMs;
            const eVirtual = b + dur - offsetMs;
            if (bVirtual > nowMs + 1e-6) {
              const r = Math.abs(bVirtual - Math.round(bVirtual)) < 1e-6 ? Math.round(bVirtual) : Math.ceil(bVirtual);
              if (r > nowMs && (min === null || T0 + r < min)) min = T0 + r;
            }
            if (eVirtual > nowMs + 1e-6) {
              const r = Math.abs(eVirtual - Math.round(eVirtual)) < 1e-6 ? Math.round(eVirtual) : Math.ceil(eVirtual);
              if (r > nowMs && (min === null || T0 + r < min)) min = T0 + r;
            }
          }
        }
        const custom = smilCustomEnds.get(el);
        if (custom) {
          pruneSmilCustom(custom, nowMs);
          if (custom.length === 0) {
            smilCustomEnds.delete(el);
          } else {
            for (let k = 0; k < custom.length; k++) {
              const ev = custom[k];
              const r = Math.abs(ev - Math.round(ev)) < 1e-6 ? Math.round(ev) : Math.ceil(ev);
              if (r > nowMs && (min === null || T0 + r < min)) min = T0 + r;
            }
          }
        }
      }
    }
    return min;
  };
  if (W.SVGAnimationElement && W.SVGAnimationElement.prototype) {
    const SAP = W.SVGAnimationElement.prototype;
    if (typeof SAP.beginElement === "function") {
      const origBeginEl = SAP.beginElement;
      define(SAP, "beginElement", function beginElement() {
        const svg = this.ownerSVGElement;
        const nowMs = vNow();
        if (svg) syncSvgEl(svg, nowMs / 1000);
        const res = origBeginEl.call(this);
        const dur = parseSmilClockMs(this.getAttribute("dur"));
        if (dur !== null && dur > 0) {
          let list = smilCustomEnds.get(this);
          if (!list) { list = []; smilCustomEnds.set(this, list); }
          else pruneSmilCustom(list, nowMs);
          list.push(nowMs + dur);
        }
        animDirty = true;
        return res;
      });
    }
    if (typeof SAP.beginElementAt === "function") {
      const origBeginElAt = SAP.beginElementAt;
      define(SAP, "beginElementAt", function beginElementAt(offset) {
        const svg = this.ownerSVGElement;
        const nowMs = vNow();
        if (svg) syncSvgEl(svg, nowMs / 1000);
        const res = origBeginElAt.call(this, offset);
        const offMs = Number(offset) * 1000;
        const dur = parseSmilClockMs(this.getAttribute("dur"));
        if (Number.isFinite(offMs) && dur !== null && dur > 0) {
          let list = smilCustomEnds.get(this);
          if (!list) { list = []; smilCustomEnds.set(this, list); }
          else pruneSmilCustom(list, nowMs);
          if (offMs > 0) list.push(nowMs + offMs);
          list.push(Math.max(0, nowMs + offMs) + dur);
        }
        animDirty = true;
        return res;
      });
    }
  }
  if (W.SVGSVGElement && W.SVGSVGElement.prototype) {
    const SP = W.SVGSVGElement.prototype;
    const origGetCT = typeof SP.getCurrentTime === "function" ? SP.getCurrentTime : null;
    origSvgSetCurrentTime = typeof SP.setCurrentTime === "function" ? SP.setCurrentTime : null;
    origSvgPauseAnimations = typeof SP.pauseAnimations === "function" ? SP.pauseAnimations : null;
    origSvgUnpauseAnimations = typeof SP.unpauseAnimations === "function" ? SP.unpauseAnimations : null;
    const origAnimsPaused = typeof SP.animationsPaused === "function" ? SP.animationsPaused : null;
    if (origGetCT) {
      define(SP, "getCurrentTime", function getCurrentTime() {
        origGetCT.call(this);
        const nowSec = vNow() / 1000;
        syncSvgEl(this, nowSec);
        return svgCurrentTimeAt(this, nowSec);
      });
    }
    if (origSvgSetCurrentTime) {
      define(SP, "setCurrentTime", function setCurrentTime(seconds) {
        const t = Math.max(0, Number(seconds));
        origSvgSetCurrentTime.call(this, toSvgFloat(t));
        if (origSvgPauseAnimations) origSvgPauseAnimations.call(this);
        smilLastSyncedSec.set(this, t);
        const st = getSvgSmilState(this);
        if (st.paused) st.pausedAtSec = t;
        else st.offsetSec = t - vNow() / 1000;
      });
    }
    if (origSvgPauseAnimations) {
      define(SP, "pauseAnimations", function pauseAnimations() {
        origSvgPauseAnimations.call(this);
        const nowSec = vNow() / 1000;
        const cur = svgCurrentTimeAt(this, nowSec);
        syncSvgEl(this, nowSec);
        const st = getSvgSmilState(this);
        st.paused = true;
        st.pausedAtSec = cur;
      });
    }
    if (origSvgUnpauseAnimations) {
      define(SP, "unpauseAnimations", function unpauseAnimations() {
        if (origSvgPauseAnimations) origSvgPauseAnimations.call(this);
        else origSvgUnpauseAnimations.call(this);
        const nowSec = vNow() / 1000;
        const st = getSvgSmilState(this);
        if (st.paused) {
          st.offsetSec = st.pausedAtSec - nowSec;
          st.paused = false;
        }
        syncSvgEl(this, nowSec);
      });
    }
    if (origAnimsPaused) {
      define(SP, "animationsPaused", function animationsPaused() {
        origAnimsPaused.call(this);
        return getSvgSmilState(this).paused;
      });
    }
  }
  if (origSvgSetCurrentTime) {
    const SVG_ANIMATED = [
      "SVGAnimatedAngle", "SVGAnimatedBoolean", "SVGAnimatedEnumeration",
      "SVGAnimatedInteger", "SVGAnimatedLength", "SVGAnimatedLengthList",
      "SVGAnimatedNumber", "SVGAnimatedNumberList", "SVGAnimatedPreserveAspectRatio",
      "SVGAnimatedRect", "SVGAnimatedString", "SVGAnimatedTransformList",
    ];
    for (const name of SVG_ANIMATED) {
      const ctor = W[name];
      const proto = ctor && ctor.prototype;
      const desc = proto && Object.getOwnPropertyDescriptor(proto, "animVal");
      if (desc && typeof desc.get === "function") {
        const origGet = desc.get;
        getter(proto, "animVal", function animVal() {
          syncAllSvgs();
          return origGet.call(this);
        });
      }
    }
  }

  // Phase 2 Virtual Animation Controller:
  // CDP Animation.setPlaybackRate(0) halts Blink's wall-clock animation advancement while keeping
  // running animations natively in playState === "running". We maintain a deterministic per-animation
  // virtual state machine for time-based timelines (a.timeline != null && a.timeline.duration == null)
  // and leave progress-based scroll/view timelines untouched (pumping a BeginFrame when present).
  let animDirty = false;
  let lastAnimCount = 0;
  let pendingViewTransitions = 0;
  const animStates = new WeakMap();
  const isTimeTimeline = (a) => Boolean(a && a.timeline && a.timeline.duration == null);

  // Track document.startViewTransition() so advance() pumps BeginFrame until .ready settles.
  if (W.Document && W.Document.prototype && typeof W.Document.prototype.startViewTransition === "function") {
    const origStartVT = W.Document.prototype.startViewTransition;
    define(W.Document.prototype, "startViewTransition", function startViewTransition(...args) {
      pendingViewTransitions += 1;
      animDirty = true;
      let vt;
      try {
        vt = origStartVT.apply(this, args);
      } catch (err) {
        pendingViewTransitions = Math.max(0, pendingViewTransitions - 1);
        throw err;
      }
      const doneReady = () => { pendingViewTransitions = Math.max(0, pendingViewTransitions - 1); };
      if (vt && vt.ready && typeof vt.ready.then === "function") vt.ready.then(doneReady, doneReady);
      else doneReady();
      return vt;
    });
  }

  const AP = W.Animation && W.Animation.prototype;
  const origAnimPause = AP && typeof AP.pause === "function" ? AP.pause : null;
  const origAnimPlay = AP && typeof AP.play === "function" ? AP.play : null;
  const origAnimReverse = AP && typeof AP.reverse === "function" ? AP.reverse : null;
  const origAnimFinish = AP && typeof AP.finish === "function" ? AP.finish : null;
  const origAnimCancel = AP && typeof AP.cancel === "function" ? AP.cancel : null;
  const origAnimUpdatePR = AP && typeof AP.updatePlaybackRate === "function" ? AP.updatePlaybackRate : null;
  const origCTDesc = AP ? Object.getOwnPropertyDescriptor(AP, "currentTime") : null;
  const origPRDesc = AP ? Object.getOwnPropertyDescriptor(AP, "playbackRate") : null;
  const origSTDesc = AP ? Object.getOwnPropertyDescriptor(AP, "startTime") : null;
  const origPSDesc = AP ? Object.getOwnPropertyDescriptor(AP, "playState") : null;

  const getEffectTiming = (a) => {
    try {
      return a && a.effect && typeof a.effect.getComputedTiming === "function" ? a.effect.getComputedTiming() : null;
    } catch {
      return null;
    }
  };

  const getEffectEndTime = (a) => {
    const t = getEffectTiming(a);
    return t && typeof t.endTime === "number" ? t.endTime : null;
  };

  const computeVirtualCT = (a, st, now) => {
    if (st.cancelled) return null;
    if (st.finished) {
      if (st.rate < 0) return 0;
      const end = getEffectEndTime(a);
      if (end !== null && Number.isFinite(end)) return end;
      return st.anchorCurrentTimeMs;
    }
    if (st.userPaused || st.cssPaused) return st.anchorCurrentTimeMs;
    return st.anchorCurrentTimeMs + (now - st.anchorVirtualMs) * st.rate;
  };

  const ensureAnimState = (a, now) => {
    if (!isTimeTimeline(a)) return null;
    const existing = animStates.get(a);
    if (existing) return existing;
    const nativePS = origPSDesc && origPSDesc.get ? origPSDesc.get.call(a) : a.playState;
    const nativePR = origPRDesc && origPRDesc.get ? origPRDesc.get.call(a) : (a.playbackRate || 1);
    const nativeCT = origCTDesc && origCTDesc.get ? origCTDesc.get.call(a) : a.currentTime;
    const isCancelled = nativePS === "idle";
    const isFinished = nativePS === "finished";
    const isCssPaused = nativePS === "paused";
    const initCT = isFinished && nativeCT !== null ? Number(nativeCT) : 0;
    const st = {
      anchorVirtualMs: now,
      anchorCurrentTimeMs: initCT,
      rate: nativePR,
      userPaused: false,
      cssPaused: isCssPaused,
      finished: isFinished,
      cancelled: isCancelled,
    };
    animStates.set(a, st);
    animDirty = true;
    if (!isCancelled && !isFinished && origCTDesc && origCTDesc.set && nativeCT !== null && Number(nativeCT) !== initCT) {
      try { origCTDesc.set.call(a, initCT); } catch {}
    }
    return st;
  };

  if (AP) {
    if (origAnimPause) {
      define(AP, "pause", function pause() {
        if (isTimeTimeline(this)) {
          const now = vNow();
          const st = ensureAnimState(this, now);
          if (st && !st.cancelled) {
            const ct = computeVirtualCT(this, st, now);
            if (ct !== null) {
              st.anchorCurrentTimeMs = ct;
              st.anchorVirtualMs = now;
              if (!st.finished && origCTDesc && origCTDesc.set) {
                try { origCTDesc.set.call(this, ct); } catch {}
              }
            }
            st.userPaused = true;
            st.finished = false;
          }
        }
        return origAnimPause.apply(this, arguments);
      });
    }
    if (origAnimPlay) {
      define(AP, "play", function play() {
        const now = vNow();
        if (isTimeTimeline(this)) {
          const st = ensureAnimState(this, now);
          if (st && !st.cancelled) {
            const savedCT = computeVirtualCT(this, st, now);
            if (savedCT !== null && origCTDesc && origCTDesc.set) {
              try { origCTDesc.set.call(this, savedCT); } catch {}
            }
          }
        }
        const res = origAnimPlay.apply(this, arguments);
        if (isTimeTimeline(this)) {
          const st = ensureAnimState(this, now);
          if (st) {
            const nativeCT = origCTDesc && origCTDesc.get ? origCTDesc.get.call(this) : null;
            st.anchorCurrentTimeMs = nativeCT !== null ? Number(nativeCT) : 0;
            st.anchorVirtualMs = now;
            st.userPaused = false;
            st.cssPaused = false;
            st.finished = false;
            st.cancelled = false;
            st.rate = origPRDesc && origPRDesc.get ? origPRDesc.get.call(this) : st.rate;
            animDirty = true;
          }
        }
        return res;
      });
    }
    if (origAnimReverse) {
      define(AP, "reverse", function reverse() {
        const now = vNow();
        let savedCT = null;
        let nextRate = -1;
        if (isTimeTimeline(this)) {
          const st = ensureAnimState(this, now);
          if (st && !st.cancelled) {
            savedCT = computeVirtualCT(this, st, now);
            nextRate = -st.rate;
            if (savedCT !== null && origCTDesc && origCTDesc.set) {
              try { origCTDesc.set.call(this, savedCT); } catch {}
            }
          }
        }
        const res = origAnimReverse.apply(this, arguments);
        if (isTimeTimeline(this)) {
          const st = ensureAnimState(this, now);
          if (st) {
            const nativeCT = origCTDesc && origCTDesc.get ? origCTDesc.get.call(this) : null;
            const ct = nativeCT !== null ? Number(nativeCT) : (savedCT !== null ? savedCT : 0);
            st.rate = nextRate;
            st.anchorCurrentTimeMs = ct;
            st.anchorVirtualMs = now;
            st.userPaused = false;
            st.cssPaused = false;
            st.finished = false;
            st.cancelled = false;
            animDirty = true;
            if (origPRDesc && origPRDesc.set) {
              try { origPRDesc.set.call(this, nextRate); } catch {}
            }
            if (origCTDesc && origCTDesc.set) {
              try { origCTDesc.set.call(this, ct); } catch {}
            }
          }
        }
        return res;
      });
    }
    if (origAnimFinish) {
      define(AP, "finish", function finish() {
        const res = origAnimFinish.apply(this, arguments);
        if (isTimeTimeline(this)) {
          const now = vNow();
          const st = ensureAnimState(this, now);
          if (st) {
            const nativeCT = origCTDesc && origCTDesc.get ? origCTDesc.get.call(this) : 0;
            st.anchorCurrentTimeMs = nativeCT !== null ? Number(nativeCT) : 0;
            st.anchorVirtualMs = now;
            st.userPaused = false;
            st.cssPaused = false;
            st.finished = true;
            st.cancelled = false;
            animDirty = true;
          }
        }
        return res;
      });
    }
    if (origAnimCancel) {
      define(AP, "cancel", function cancel() {
        const res = origAnimCancel.apply(this, arguments);
        if (isTimeTimeline(this)) {
          const st = animStates.get(this);
          if (st) {
            st.cancelled = true;
            st.finished = false;
            st.userPaused = false;
            st.cssPaused = false;
          }
          animDirty = true;
        }
        return res;
      });
    }
    if (origAnimUpdatePR) {
      define(AP, "updatePlaybackRate", function updatePlaybackRate(rate) {
        const now = vNow();
        let savedCT = null;
        if (isTimeTimeline(this)) {
          const st = ensureAnimState(this, now);
          if (st && !st.cancelled) {
            savedCT = computeVirtualCT(this, st, now);
            if (savedCT !== null && origCTDesc && origCTDesc.set) {
              try { origCTDesc.set.call(this, savedCT); } catch {}
            }
          }
        }
        const res = origAnimUpdatePR.apply(this, arguments);
        if (isTimeTimeline(this)) {
          const st = ensureAnimState(this, now);
          if (st && !st.cancelled) {
            if (savedCT !== null) {
              st.anchorCurrentTimeMs = savedCT;
              st.anchorVirtualMs = now;
            }
            st.rate = Number(rate);
            if (origPRDesc && origPRDesc.set) {
              try { origPRDesc.set.call(this, st.rate); } catch {}
              if (savedCT !== null && origCTDesc && origCTDesc.set) {
                try { origCTDesc.set.call(this, savedCT); } catch {}
              }
            }
          }
        }
        return res;
      });
    }
    if (origCTDesc && origCTDesc.get && origCTDesc.set) {
      Object.defineProperty(AP, "currentTime", {
        configurable: true,
        enumerable: origCTDesc.enumerable !== false,
        get() {
          if (isTimeTimeline(this)) {
            const st = animStates.get(this);
            if (st) {
              if (st.cancelled) return null;
              const ct = computeVirtualCT(this, st, vNow());
              if (ct === null) return null;
              if (st.finished) return ct;
              if (st.userPaused || st.cssPaused) return ct;
              if (st.rate > 0) {
                const end = getEffectEndTime(this);
                if (end !== null && Number.isFinite(end) && ct >= end) return end;
                return Math.max(0, ct);
              }
              if (st.rate < 0) return Math.max(0, ct);
              return ct;
            }
          }
          return origCTDesc.get.call(this);
        },
        set(val) {
          origCTDesc.set.call(this, val);
          if (isTimeTimeline(this)) {
            const now = vNow();
            const st = ensureAnimState(this, now);
            if (st) {
              if (val === null) {
                st.cancelled = true;
                st.finished = false;
              } else {
                const n = Number(val);
                st.anchorCurrentTimeMs = n;
                st.anchorVirtualMs = now;
                st.cancelled = false;
                const nativePS = origPSDesc && origPSDesc.get ? origPSDesc.get.call(this) : this.playState;
                st.finished = nativePS === "finished";
              }
            }
          }
        },
      });
    }
    if (origPRDesc && origPRDesc.get && origPRDesc.set) {
      Object.defineProperty(AP, "playbackRate", {
        configurable: true,
        enumerable: origPRDesc.enumerable !== false,
        get() {
          if (isTimeTimeline(this)) {
            const st = animStates.get(this);
            if (st && !st.cancelled) return st.rate;
          }
          return origPRDesc.get.call(this);
        },
        set(val) {
          const now = vNow();
          let savedCT = null;
          if (isTimeTimeline(this)) {
            const st = ensureAnimState(this, now);
            if (st && !st.cancelled) {
              savedCT = computeVirtualCT(this, st, now);
              if (savedCT !== null && origCTDesc && origCTDesc.set) {
                try { origCTDesc.set.call(this, savedCT); } catch {}
              }
            }
          }
          origPRDesc.set.call(this, val);
          if (isTimeTimeline(this)) {
            const st = ensureAnimState(this, now);
            if (st && !st.cancelled) {
              if (savedCT !== null) {
                st.anchorCurrentTimeMs = savedCT;
                st.anchorVirtualMs = now;
              }
              st.rate = origPRDesc.get.call(this);
              if (savedCT !== null && origCTDesc && origCTDesc.set) {
                try { origCTDesc.set.call(this, savedCT); } catch {}
              }
            }
          }
        },
      });
    }
    if (origSTDesc && origSTDesc.get) {
      Object.defineProperty(AP, "startTime", {
        configurable: true,
        enumerable: origSTDesc.enumerable !== false,
        get() {
          if (isTimeTimeline(this)) {
            const st = animStates.get(this) || ensureAnimState(this, vNow());
            if (st) {
              if (st.cancelled || st.userPaused || st.cssPaused) return null;
              if (st.rate === 0) return st.anchorVirtualMs;
              return st.anchorVirtualMs - st.anchorCurrentTimeMs / st.rate;
            }
          }
          return origSTDesc.get.call(this);
        },
        set: origSTDesc.set ? function set(val) {
          origSTDesc.set.call(this, val);
          if (isTimeTimeline(this)) {
            const now = vNow();
            const st = ensureAnimState(this, now);
            if (st) {
              if (val === null) {
                st.userPaused = true;
              } else {
                const s = Number(val);
                st.anchorVirtualMs = now;
                st.anchorCurrentTimeMs = (now - s) * st.rate;
                st.userPaused = false;
                st.cancelled = false;
              }
            }
          }
        } : undefined,
      });
    }
  }

  // Wrap Element.prototype.animate on ALL OSes so WAAPI animations register synchronously at vNow().
  if (W.Element && W.Element.prototype && typeof W.Element.prototype.animate === "function") {
    const origAnimate = W.Element.prototype.animate;
    define(W.Element.prototype, "animate", function animate(...a) {
      const an = origAnimate.apply(this, a);
      if (isTimeTimeline(an)) {
        const now = vNow();
        const pr = origPRDesc && origPRDesc.get ? origPRDesc.get.call(an) : (an.playbackRate || 1);
        animStates.set(an, {
          anchorVirtualMs: now,
          anchorCurrentTimeMs: 0,
          rate: pr,
          userPaused: false,
          cssPaused: false,
          finished: false,
          cancelled: false,
        });
        animDirty = true;
        if (origCTDesc && origCTDesc.set) {
          try { origCTDesc.set.call(an, 0); } catch {}
        }
      }
      return an;
    });
  }
  W.addEventListener("DOMContentLoaded", () => captureNewAnims(vNow()));

  const hasProgressAnims = () => {
    if (!document.getAnimations) return false;
    for (const a of document.getAnimations({ subtree: true })) {
      if (a && a.timeline && a.timeline.duration != null) return true;
    }
    return false;
  };

  const reconcileNativePlayState = (a, st, now) => {
    const nativePS = origPSDesc && origPSDesc.get ? origPSDesc.get.call(a) : a.playState;
    if (nativePS === "idle") {
      if (!st.cancelled) {
        st.cancelled = true;
        animDirty = true;
      }
      return nativePS;
    }
    // Respect CSS animation-play-state: paused vs running
    if (!st.userPaused && !st.finished) {
      if (!st.cssPaused && nativePS === "paused") {
        const ct = computeVirtualCT(a, st, now);
        if (ct !== null) {
          st.anchorCurrentTimeMs = ct;
          st.anchorVirtualMs = now;
          if (origCTDesc && origCTDesc.set) { try { origCTDesc.set.call(a, ct); } catch {} }
        }
        st.cssPaused = true;
        animDirty = true;
      } else if (st.cssPaused && nativePS === "running") {
        st.cssPaused = false;
        st.anchorVirtualMs = now;
        if (origCTDesc && origCTDesc.set) { try { origCTDesc.set.call(a, st.anchorCurrentTimeMs); } catch {} }
        animDirty = true;
      }
    }
    return nativePS;
  };

  const syncSingleAnim = (a, now) => {
    if (!isTimeTimeline(a)) return;
    const st = ensureAnimState(a, now);
    if (!st || st.cancelled) return;
    const nativePS = reconcileNativePlayState(a, st, now);
    if (nativePS === "idle" || st.cancelled) return;
    if (st.userPaused || st.cssPaused) {
      if (origCTDesc && origCTDesc.set) { try { origCTDesc.set.call(a, st.anchorCurrentTimeMs); } catch {} }
      return;
    }
    if (st.finished) return;
    const rawCT = st.anchorCurrentTimeMs + (now - st.anchorVirtualMs) * st.rate;
    if (st.rate > 0) {
      const end = getEffectEndTime(a);
      if (end !== null && Number.isFinite(end) && rawCT >= end - 1e-6) {
        st.anchorCurrentTimeMs = end;
        st.anchorVirtualMs = now;
        st.finished = true;
        animDirty = true;
        if (origCTDesc && origCTDesc.set) { try { origCTDesc.set.call(a, end); } catch {} }
        if (origAnimFinish) { try { origAnimFinish.call(a); } catch {} }
        return;
      }
      if (origCTDesc && origCTDesc.set) { try { origCTDesc.set.call(a, Math.max(0, rawCT)); } catch {} }
    } else if (st.rate < 0) {
      if (rawCT <= 1e-6) {
        st.anchorCurrentTimeMs = 0;
        st.anchorVirtualMs = now;
        st.finished = true;
        animDirty = true;
        if (origCTDesc && origCTDesc.set) { try { origCTDesc.set.call(a, 0); } catch {} }
        if (origAnimFinish) { try { origAnimFinish.call(a); } catch {} }
        return;
      }
      if (origCTDesc && origCTDesc.set) { try { origCTDesc.set.call(a, rawCT); } catch {} }
    }
  };

  const captureNewAnims = (atMs) => {
    const now = typeof atMs === "number" ? atMs : vNow();
    if (!document.getAnimations) return;
    if (document.body) void document.body.offsetHeight;
    const list = document.getAnimations({ subtree: true });
    if (list.length !== lastAnimCount) {
      animDirty = true;
      lastAnimCount = list.length;
    }
    for (const a of list) {
      if (!isTimeTimeline(a)) continue;
      const st = ensureAnimState(a, now);
      if (st && !st.cancelled) reconcileNativePlayState(a, st, now);
    }
  };

  const syncAnimations = (nowMs, clearDirty) => {
    const now = typeof nowMs === "number" ? nowMs - T0 : vNow();
    if (document.getAnimations) {
      if (document.body) void document.body.offsetHeight;
      const list = document.getAnimations({ subtree: true });
      if (list.length !== lastAnimCount) {
        animDirty = true;
        lastAnimCount = list.length;
      }
      for (const a of list) {
        syncSingleAnim(a, now);
      }
    }
    syncAllSvgs(now / 1000);
    if (clearDirty) animDirty = false;
  };

  function ownSoonestAnimMs() {
    const now = vNow();
    let min = null;
    if (document.getAnimations) {
      if (document.body) void document.body.offsetHeight;
      for (const a of document.getAnimations({ subtree: true })) {
        if (!isTimeTimeline(a)) continue;
        const st = ensureAnimState(a, now);
        if (!st || st.cancelled) continue;
        reconcileNativePlayState(a, st, now);
        if (st.cancelled || st.finished || st.userPaused || st.cssPaused || st.rate === 0) continue;
        const timing = getEffectTiming(a);
        if (!timing) continue;
        const ct = computeVirtualCT(a, st, now);
        if (ct === null) continue;
        let nextCT = null;
        if (st.rate > 0) {
          const delay = typeof timing.delay === "number" && Number.isFinite(timing.delay) ? timing.delay : 0;
          const dur = typeof timing.duration === "number" && Number.isFinite(timing.duration) ? timing.duration : 0;
          const iters = typeof timing.iterations === "number" ? timing.iterations : 1;
          const end = typeof timing.endTime === "number" ? timing.endTime : null;
          if (delay > 0 && ct < delay - 1e-6) {
            nextCT = delay;
          } else if (dur > 0 && Number.isFinite(iters) && iters > 1 && iters <= 64) {
            const elapsedInActive = ct - delay;
            const nextIterIdx = Math.floor(elapsedInActive / dur + 1e-6) + 1;
            if (nextIterIdx < iters) {
              const iterCT = delay + nextIterIdx * dur;
              if (iterCT > ct + 1e-6) nextCT = iterCT;
            }
          }
          if (nextCT === null && end !== null && Number.isFinite(end) && ct < end - 1e-6) {
            nextCT = end;
          }
        } else {
          if (ct > 1e-6) nextCT = 0;
        }
        if (nextCT !== null) {
          const vAt = st.anchorVirtualMs + (nextCT - st.anchorCurrentTimeMs) / st.rate;
          if (Number.isFinite(vAt) && vAt > now + 1e-6) {
            const rounded = Math.abs(vAt - Math.round(vAt)) < 1e-6 ? Math.round(vAt) : Math.ceil(vAt);
            const epochMs = T0 + rounded;
            if (epochMs > T0 + now && (min === null || epochMs < min)) min = epochMs;
          }
        }
      }
    }
    const smilMs = ownSoonestSmilMs(now);
    if (smilMs !== null && (min === null || smilMs < min)) min = smilMs;
    return min;
  }
  W.__tearPinClock = (nsStr, baseVirtualMs, baseRawMs) => {
    const rawNow = Math.floor(OrigDateNow());
    if (nsStr === null) {
      pinnedNs = null;
      if (typeof baseVirtualMs === "number") unpinBaseVirtualMs = baseVirtualMs;
      unpinBaseRawMs = typeof baseRawMs === "number" ? baseRawMs : rawNow;
      return unpinBaseRawMs;
    }
    pinnedNs = BigInt(nsStr);
    unpinBaseVirtualMs = Number(pinnedNs / NS_PER_MS);
    unpinBaseRawMs = rawNow;
    return unpinBaseRawMs;
  };
  W.__tearSyncAnimations = syncAnimations;

  // Drift-gated passive timer observer: Blink VirtualTime drives timers natively; if Blink's
  // post-navigation +10ms jump or pulsePinned fires a callback before tear's allowedMs ceiling
  // (or while inAct is true), hold it. Once due, new callbacks must also wait behind
  // older held timers, including those in other realms that share the same root.
  const pendingTimers = new Map(), pendingTimerSeqs = new Map(), heldTimers = new Map(), pendingRafs = new Map();
  const origSetTimeout = W.setTimeout.bind(W), origClearTimeout = W.clearTimeout.bind(W);
  const origSetInterval = W.setInterval.bind(W), origClearInterval = W.clearInterval.bind(W);
  const origRAF = W.requestAnimationFrame.bind(W), origCAF = W.cancelAnimationFrame.bind(W);
  const clampDelay = (d) => { const n = Number(d); return !Number.isFinite(n) || n <= 0 || n > 2147483647 ? 0 : Math.floor(n); };
  let macRafSeq = 1, timerSeq = 1, hasObservers = false;
  const ownTimerOrder = { nextSeq: 1, heldRealms: new Set() };
  const timerRoots = topRoot === topWin ? [topWin] : [topRoot, topWin];
  // Opaque-origin frames have no Navigation API, but `beforeunload` fires at the same point.
  // It only ends batching: nothing tells when a mailto: link or stop() ends the navigation,
  // so timers held until then could be stuck. Chromium skips it without a body, and
  // document.open() removes the listener and the root, so batch only until the parsed body or
  // root is removed. A callback can put it back, so observe the removal: its record arrives
  // in the callback's microtasks, before the next timer.
  let parsedBody, parsedRoot, drainOpaqueRemovals;
  const opaqueOrigin = W.origin === "null";
  const navCurrentEntryGet = W.Navigation && Object.getOwnPropertyDescriptor(W.Navigation.prototype, "currentEntry")?.get;
  const rawNavCurrentEntry = navCurrentEntryGet ? Function.prototype.call.bind(navCurrentEntryGet) : null;
  if (opaqueOrigin && !isDetWorker) {
    const rawDocBody = Function.prototype.call.bind(Object.getOwnPropertyDescriptor(Document.prototype, "body").get);
    const rawDocRoot = Function.prototype.call.bind(Object.getOwnPropertyDescriptor(Document.prototype, "documentElement").get);
    const rawRemovedNodes = Function.prototype.call.bind(Object.getOwnPropertyDescriptor(W.MutationRecord.prototype, "removedNodes").get);
    const rawNodeListLength = Function.prototype.call.bind(Object.getOwnPropertyDescriptor(W.NodeList.prototype, "length").get);
    let disconnect;
    const endBatch = () => { parsedBody = parsedRoot = null; disconnect(); };
    const checkRemovals = (records) => {
      for (let r = 0; r < records.length; r++) {
        const removed = rawRemovedNodes(records[r]);
        for (let i = 0, n = rawNodeListLength(removed); i < n; i++) {
          if (removed[i] === parsedBody || removed[i] === parsedRoot) { endBatch(); return; }
        }
      }
    };
    const observer = new W.MutationObserver(checkRemovals);
    const observe = observer.observe.bind(observer);
    const takeRecords = observer.takeRecords.bind(observer);
    disconnect = observer.disconnect.bind(observer);
    drainOpaqueRemovals = () => { if (parsedBody != null) checkRemovals(takeRecords()); };
    const observeOpts = { __proto__: null, childList: true };
    rawEtAdd(W, "DOMContentLoaded", (event) => {
      if (!event.isTrusted || parsedBody !== undefined) return;
      parsedBody = rawDocBody(W.document);
      if (parsedBody === null) return;
      parsedRoot = rawDocRoot(W.document);
      // Not the subtree: changes inside the body are common and don't matter here.
      observe(W.document, observeOpts);
      if (parsedRoot !== null) observe(parsedRoot, observeOpts);
    }, true);
    rawEtAdd(W, "beforeunload", (event) => { if (event.isTrusted) endBatch(); });
  }
  const timerRealm = {
    heldTimers, release: releaseHeld, live: timerRealmIsLive, navigating: timerNavigationPending, url: () => W.location.href,
    canBatch: () => {
      if (isDetWorker) return true;
      if (!opaqueOrigin) {
        return timerNavigation != null && (rawNavCurrentEntry ? rawNavCurrentEntry(timerNavigation) : timerNavigation.currentEntry) != null;
      }
      if (parsedBody == null) return false;
      drainOpaqueRemovals();
      return parsedBody != null;
    },
  };
  let heldOrder = null;
  let markedRawMs = Infinity;
  const documentSettled = () => W.document.readyState === "complete" && !timerNavigationPending();
  const timerNavigation = W.navigation;
  let departingNavigation = null, departures = 0;
  // Other schemes, such as mailto:, normally leave the document in place, and no event says so.
  const replacesDocument = /^(https?|blob|data|about|file):/;
  timerNavigation?.addEventListener("navigate", (event) => {
    if (event.isTrusted && !event.destination.sameDocument && event.downloadRequest === null &&
        replacesDocument.test(event.destination.url)) { departingNavigation = event; departures += 1; }
  });
  const endTimerNavigation = (event) => { if (event.isTrusted) departingNavigation = null; };
  timerNavigation?.addEventListener("navigateerror", endTimerNavigation);
  timerNavigation?.addEventListener("navigatesuccess", endTimerNavigation);
  // The id of the navigation that may replace this document, or false.
  function timerNavigationPending() {
    if (departingNavigation !== null && !departingNavigation.defaultPrevented &&
        !departingNavigation.signal.aborted && timerNavigation.transition === null) return `${DOC}/${departures}`;
    // Same-origin frames and worker iframes leave with their ancestors.
    try { return W.parent !== W && (W.parent.__tear?.timerNavigationPending() ?? false); } catch { return false; }
  }
  function cancelTimerNavigation(url) {
    // Chromium can abort a request (for example on HTTP 204) without sending
    // navigateerror to the old document. Let its held timers run again.
    if (departingNavigation === null) return;
    const destination = new RealURL(departingNavigation.destination.url);
    const request = new RealURL(url);
    destination.hash = request.hash = "";
    if (destination.href === request.href) departingNavigation = null;
  }
  function timerRealmIsLive() {
    // A popup can reuse its initial about:blank realm for the first document.
    try { return !W.closed && leaving !== W.document && W.__tear?.flushHeld === flushHeld; } catch { return false; }
  }
  function timerOrder() {
    // A popup can outlive its opener's document. Look up the current order and
    // move any held timers with it before the host gives Blink more time.
    let order = ownTimerOrder;
    for (const root of timerRoots) {
      try {
        const shared = !root.closed && root.__tear?.ownTimerOrder;
        if (shared) { order = shared; break; }
      } catch {}
    }
    order.nextSeq = Math.max(order.nextSeq, timerSeq);
    if (heldTimers.size > 0 && heldOrder !== order) {
      heldOrder?.heldRealms.delete(timerRealm);
      order.heldRealms.add(timerRealm);
      heldOrder = order;
    }
    return order;
  }
  function nextTimerSeq() {
    const order = timerOrder(), seq = order.nextSeq++;
    timerSeq = order.nextSeq;
    return seq;
  }
  const precedes = (a, b) => a.due < b.due || (a.due === b.due && a.seq < b.seq);
  function oldestHeldTimer(excludedRealm) {
    const { heldRealms } = timerOrder();
    let oldest = null;
    for (const realm of heldRealms) {
      if (realm === excludedRealm) continue;
      if (!realm.live()) { heldRealms.delete(realm); continue; }
      for (const timer of realm.heldTimers.values()) {
        if (oldest === null || precedes(timer, oldest)) oldest = timer;
      }
    }
    return oldest;
  }
  function holdTimer(timer) {
    heldTimers.set(timer.id, { ...timer, realm: timerRealm });
    if (heldTimers.size === 1) timerOrder();
  }
  function unholdTimer(id) {
    if (heldTimers.delete(id) && heldTimers.size === 0) {
      heldOrder.heldRealms.delete(timerRealm);
      heldOrder = null;
    }
  }
  function forgetTimer(id) {
    pendingTimers.delete(id); pendingTimerSeqs.delete(id); unholdTimer(id);
  }
  const macRafQ = new Map(), macObservers = [];
  const advanceUnpinFloor = (dueMs) => {
    if (isDetWorker && topWin !== W && topWin.__tear && typeof topWin.__tear.advanceUnpinFloor === "function") {
      topWin.__tear.advanceUnpinFloor(dueMs);
      return;
    }
    if (pinnedNs !== null) return;
    if (dueMs > unpinBaseVirtualMs) {
      unpinBaseVirtualMs = dueMs;
      unpinBaseRawMs = Math.floor(OrigDateNow());
    }
  };
  const runAt = (dueMs, fn, a) => {
    advanceUnpinFloor(dueMs);
    const prev = cbPinNs; cbPinNs = BigInt(dueMs) * NS_PER_MS;
    if (!isDetWorker) syncAnimations(dueMs, false);
    else syncAllSvgs(Number(cbPinNs - T0_NS) / 1e9);
    try { return fn(...a); } finally { captureNewAnims(Number(cbPinNs - T0_NS) / 1e6); cbPinNs = prev; }
  };
  function shouldHold(due, seq) {
    const { allowedMs, inAct } = getCeiling();
    if (inAct || due > allowedMs || timerNavigationPending()) return true;
    const oldest = oldestHeldTimer();
    return oldest !== null && precedes(oldest, { due, seq });
  }
  W.setTimeout = function setTimeout(fn, delay, ...args) {
    activity += 1; const ms = clampDelay(delay), due = curMs() + ms, seq = nextTimerSeq();
    const invoke = typeof fn === "function" ? fn : () => (0, eval)(String(fn));
    const wrapped = () => {
      if (!pendingTimers.has(id)) return;
      if (shouldHold(due, seq)) { holdTimer({ id, due, seq, fn: invoke, args, period: 0 }); return; }
      forgetTimer(id); activity += 1;
      runAt(due, invoke, args);
    };
    const id = origSetTimeout(wrapped, ms);
    pendingTimers.set(id, due); pendingTimerSeqs.set(id, seq);
    if (isDetWorker && typeof topRoot.__tearActiveYieldBoot === "function") topRoot.__tearActiveYieldBoot();
    return id;
  };
  W.clearTimeout = function clearTimeout(id) { forgetTimer(id); return origClearTimeout(id); };
  W.setInterval = function setInterval(fn, delay, ...args) {
    activity += 1; const ms = Math.max(1, clampDelay(delay)), seq = nextTimerSeq();
    const invoke = typeof fn === "function" ? fn : () => (0, eval)(String(fn));
    const wrapped = () => {
      const due = pendingTimers.get(id);
      if (due === undefined) return;
      if (shouldHold(due, seq)) {
        if (!heldTimers.has(id)) holdTimer({ id, due, seq, fn: invoke, args, period: ms });
        return;
      }
      unholdTimer(id);
      pendingTimers.set(id, due + ms);
      activity += 1;
      runAt(due, invoke, args);
    };
    const id = origSetInterval(wrapped, ms);
    pendingTimers.set(id, curMs() + ms); pendingTimerSeqs.set(id, seq);
    if (isDetWorker && typeof topRoot.__tearActiveYieldBoot === "function") topRoot.__tearActiveYieldBoot();
    return id;
  };
  W.clearInterval = function clearInterval(id) { forgetTimer(id); return origClearInterval(id); };
  if (W.requestIdleCallback) {
    const idleTimers = new Map();
    let idleSeq = 1;
    W.requestIdleCallback = function requestIdleCallback(cb, opts) {
      const id = idleSeq++;
      const timeout = opts && typeof opts.timeout === "number" && Number.isFinite(opts.timeout) ? clampDelay(opts.timeout) : null;
      const delay = timeout !== null && timeout === 0 ? 0 : 1;
      const didTimeout = timeout !== null && delay >= timeout;
      const tid = W.setTimeout(() => { idleTimers.delete(id); cb({ didTimeout, timeRemaining: () => 50 }); }, delay);
      idleTimers.set(id, tid);
      return id;
    };
    W.cancelIdleCallback = function cancelIdleCallback(id) {
      const tid = idleTimers.get(id);
      if (tid !== undefined) { idleTimers.delete(id); W.clearTimeout(tid); }
    };
  }
  function flushHeld(targetMs) {
    allowedMs = targetMs; inAct = false;
    const timer = readyHeldTimer(targetMs);
    if (timer === null) return moreHeld(targetMs);
    const { realm, due } = timer;
    // Without a way to see the document leave, release one timer per evaluation.
    const canBatch = realm.canBatch();
    if (canBatch) {
      const other = oldestHeldTimer(realm);
      let count = 0;
      for (const held of realm.heldTimers.values()) {
        if (held.due === due && (other === null || precedes(held, other))) count += 1;
      }
      if (count > 1) return flushHeldBatch(realm, due, count, targetMs);
    }
    realm.release(timer, targetMs);
    // The callback runs in a microtask. An empty batch answers after it, so a navigation it starts counts.
    return canBatch ? flushHeldBatch(realm, due, 0, targetMs) : moreHeld(targetMs);
  }

  // Whether a due timer is still held. A pending navigation is reported even when no timer is due,
  // because its outcome decides how the next ones run. `holding` is the document of the due timer.
  function moreHeld(targetMs) {
    const timer = oldestHeldTimer();
    const due = timer !== null && timer.due <= targetMs;
    const navigation = due ? timer.realm.navigating() : timerNavigationPending();
    return navigation ? { navigation, holding: due ? timer.realm.url() : null } : due;
  }

  function readyHeldTimer(targetMs) {
    const timer = oldestHeldTimer();
    return timer !== null && timer.due <= targetMs && !timer.realm.navigating() ? timer : null;
  }

  const RealFileReader = W.FileReader;
  const TimerBatchPromise = W.Promise;
  const addReaderListener = Function.prototype.call.bind(RealFileReader.prototype.addEventListener);
  const readTimerBatch = Function.prototype.call.bind(RealFileReader.prototype.readAsArrayBuffer);
  const stopTimerBatch = Function.prototype.call.bind(W.Event.prototype.stopImmediatePropagation);
  const emptyTimerBlob = new RealBlob();
  // A FileReader event runs even with virtual time paused. Its native dispatch
  // drains microtasks after each listener without running another browser task.
  function flushHeldBatch(realm, due, count, targetMs) {
    return new TimerBatchPromise((resolve) => {
      const reader = new RealFileReader();
      for (let i = 0; i < count; i++) {
        addReaderListener(reader, "loadend", (event) => {
          // The previous timer's microtasks can cancel the next timer or navigate.
          const timer = readyHeldTimer(targetMs);
          if (timer?.realm === realm && timer.due === due && realm.canBatch()) {
            realm.release(timer, targetMs);
          } else {
            stopTimerBatch(event);
            resolve(moreHeld(targetMs));
          }
        });
      }
      addReaderListener(reader, "loadend", () => resolve(moreHeld(targetMs)));
      readTimerBatch(reader, emptyTimerBlob);
    });
  }
  const queueTimerCallback = W.queueMicrotask.bind(W);
  function releaseHeld(timer, targetMs) {
    const { id, due, period, fn, args } = timer;
    if (period > 0) {
      const nextDue = due + period;
      pendingTimers.set(id, nextDue);
      if (nextDue <= targetMs) heldTimers.set(id, { ...timer, due: nextDue });
      else unholdTimer(id);
    } else {
      forgetTimer(id);
    }
    // Enter the timer's own realm on an empty stack, even when another window
    // picked it. The flush gives its microtasks a checkpoint before the next timer.
    queueTimerCallback(() => {
      activity += 1;
      try { runAt(due, fn, args); } catch (e) {
        if (isDetWorker) {
          const ev = new ErrorEvent("error", { error: e, message: String(e && e.message || e), cancelable: true });
          let handled = false;
          if (typeof W.onerror === "function") {
            try { if (W.onerror.call(W, ev.message, "", 0, 0, e) === true) handled = true; } catch {}
          }
          W.__tearHandlingSyncError = true;
          try { W.dispatchEvent(ev); } finally { W.__tearHandlingSyncError = false; }
          if (ev.defaultPrevented) handled = true;
          if (!handled) {
            if (typeof W.__tearWorkerErrorHandler === "function") W.__tearWorkerErrorHandler(e);
            else failure(e);
          }
        } else {
          failure(e);
        }
      }
    });
  }
  if (cfg.macMode) {
    // Gate 3 (macOS BeginFrameControl unsupported): gate rAF, ResizeObserver & IntersectionObserver.
    W.requestAnimationFrame = (cb) => { activity += 1; const id = macRafSeq++; macRafQ.set(id, cb); pendingRafs.set(id, curMs() + 16); return id; };
    W.cancelAnimationFrame = (id) => { macRafQ.delete(id); pendingRafs.delete(id); };
    if (W.ResizeObserver) {
      W.ResizeObserver = class DeterministicResizeObserver {
        constructor(cb) { hasObservers = true; this._cb = cb; this._els = new Map(); macObservers.push(this); }
        observe(el) { hasObservers = true; if (!this._els.has(el)) this._els.set(el, null); }
        unobserve(el) { this._els.delete(el); }
        disconnect() { this._els.clear(); }
        _flush() {
          const entries = [];
          for (const [el, prev] of Array.from(this._els.entries())) {
            if (!el || !el.isConnected) continue;
            const r = el.getBoundingClientRect();
            const key = r.width + "," + r.height;
            if (prev !== key) {
              this._els.set(el, key);
              const box = [{ inlineSize: r.width, blockSize: r.height }];
              entries.push({ target: el, contentRect: r, borderBoxSize: box, contentBoxSize: box, devicePixelContentBoxSize: box });
            }
          }
          if (entries.length) { try { this._cb(entries, this); } catch (e) { failure(e); } }
        }
      };
    }
    if (W.IntersectionObserver) {
      W.IntersectionObserver = class DeterministicIntersectionObserver {
        constructor(cb, opts) { hasObservers = true; this._cb = cb; this._opts = opts || {}; this._els = new Map(); this._q = []; macObservers.push(this); }
        observe(el) { hasObservers = true; if (!this._els.has(el)) this._els.set(el, null); }
        unobserve(el) { this._els.delete(el); }
        disconnect() { this._els.clear(); this._q = []; }
        takeRecords() { return this._q.splice(0); }
        _flush() {
          const entries = [];
          const vw = W.innerWidth || 0, vh = W.innerHeight || 0;
          const rootRect = this._opts.root && typeof this._opts.root.getBoundingClientRect === "function"
            ? this._opts.root.getBoundingClientRect()
            : { left: 0, top: 0, right: vw, bottom: vh, width: vw, height: vh, x: 0, y: 0 };
          for (const [el, prev] of Array.from(this._els.entries())) {
            if (!el || !el.isConnected) continue;
            const r = el.getBoundingClientRect();
            const ix = Math.max(0, Math.min(r.right, rootRect.right) - Math.max(r.left, rootRect.left));
            const iy = Math.max(0, Math.min(r.bottom, rootRect.bottom) - Math.max(r.top, rootRect.top));
            const isIntersecting = r.width > 0 && r.height > 0 && ix > 0 && iy > 0;
            const ratio = (r.width * r.height) > 0 ? (ix * iy) / (r.width * r.height) : (isIntersecting ? 1 : 0);
            const key = (isIntersecting ? "1" : "0") + ":" + ratio.toFixed(4);
            if (prev !== key) {
              this._els.set(el, key);
              entries.push({
                target: el,
                isIntersecting,
                intersectionRatio: ratio,
                boundingClientRect: r,
                intersectionRect: { left: Math.max(r.left, rootRect.left), top: Math.max(r.top, rootRect.top), right: Math.min(r.right, rootRect.right), bottom: Math.min(r.bottom, rootRect.bottom), width: ix, height: iy, x: Math.max(r.left, rootRect.left), y: Math.max(r.top, rootRect.top) },
                rootBounds: rootRect,
                time: vNow(),
              });
            }
          }
          if (entries.length) { try { this._cb(entries, this); } catch (e) { failure(e); } }
        }
      };
    }
  } else {
    W.requestAnimationFrame = (cb) => {
      activity += 1; const id = macRafSeq++; macRafQ.set(id, cb); pendingRafs.set(id, curMs() + 16); return id;
    };
    W.cancelAnimationFrame = (id) => { macRafQ.delete(id); pendingRafs.delete(id); origCAF(id); };
    if (W.ResizeObserver) {
      const OrigRO = W.ResizeObserver;
      W.ResizeObserver = new Proxy(OrigRO, { construct(t, a, nt) { hasObservers = true; return Reflect.construct(t, a, nt); } });
    }
    if (W.IntersectionObserver) {
      const OrigIO = W.IntersectionObserver;
      W.IntersectionObserver = new Proxy(OrigIO, { construct(t, a, nt) { hasObservers = true; return Reflect.construct(t, a, nt); } });
    }
  }
  W.__tearArmRafs = (upToMs) => {
    const due = typeof upToMs === "number" ? upToMs : curMs();
    for (const [id, cb] of Array.from(macRafQ.entries())) {
      const t = pendingRafs.get(id);
      if (t !== undefined && t <= due) {
        macRafQ.delete(id);
        origRAF(() => { pendingRafs.delete(id); activity += 1; runAt(t, () => cb(vNow()), []); });
      }
    }
  };
  W.__tearFlushObservers = (nowMs) => {
    syncAnimations(nowMs);
    for (const obs of macObservers) obs._flush();
  };
  W.__tearFlushFrame = (upToMs) => {
    const due = typeof upToMs === "number" ? upToMs : curMs();
    syncAnimations(due);
    for (const obs of macObservers) obs._flush();
    for (const [id, cb] of Array.from(macRafQ.entries())) {
      const t = pendingRafs.get(id);
      if (t !== undefined && t <= due) { macRafQ.delete(id); pendingRafs.delete(id); activity += 1; runAt(t, () => cb(vNow()), []); }
    }
  };
  W.__tearWaitCompositorCommit = () => new Promise((r) => origRAF(() => origRAF(() => r())));
  W.__tearWaitFrame = () => new Promise((r) => origRAF(() => r()));
  if (W.AbortSignal && typeof W.AbortSignal.timeout === "function") {
    define(W.AbortSignal, "timeout", function timeout(ms) {
      if (arguments.length < 1) throw new TypeError("Failed to execute 'timeout' on 'AbortSignal': 1 argument required, but only 0 present.");
      const n = Number(ms);
      if (!Number.isFinite(n) || n < 0) throw new TypeError("Failed to execute 'timeout' on 'AbortSignal': Value is outside the 'unsigned long long' value range.");
      const ac = new AbortController();
      W.setTimeout(() => ac.abort(new DOMException("signal timed out", "TimeoutError")), Math.trunc(n));
      return ac.signal;
    });
  }
  if (W.scheduler && typeof W.scheduler.postTask === "function") {
    const origPost = W.scheduler.postTask.bind(W.scheduler);
    let taskSeq = -1000000;
    define(W.scheduler, "postTask", (cb, opts) => {
      const k = taskSeq--, ms = opts && opts.delay ? clampDelay(opts.delay) : 0, due = curMs() + ms, seq = nextTimerSeq();
      const sig = opts && opts.signal && typeof opts.signal.addEventListener === "function" ? opts.signal : null;
      const cleanup = () => forgetTimer(k);
      if (ms > 0 && !(sig && sig.aborted)) {
        pendingTimers.set(k, due); pendingTimerSeqs.set(k, seq);
        if (sig) sig.addEventListener("abort", cleanup, { once: true });
      }
      try {
        return origPost(() => {
          if (sig) sig.removeEventListener("abort", cleanup);
          if (ms > 0 && shouldHold(due, seq)) {
            return new Promise((res, rej) => {
              const onAbort = () => { cleanup(); rej(sig.reason); };
              if (sig) {
                if (sig.aborted) { onAbort(); return; }
                sig.addEventListener("abort", onAbort, { once: true });
              }
              holdTimer({
                id: k, due, seq,
                fn: () => {
                  if (sig) sig.removeEventListener("abort", onAbort);
                  try { res(cb()); } catch (e) { rej(e); }
                },
                args: [], period: 0,
              });
            });
          }
          cleanup(); activity += 1; return runAt(due, cb, []);
        }, opts);
      } catch (err) {
        if (sig) sig.removeEventListener("abort", cleanup);
        cleanup();
        throw err;
      }
    });
  }

  // -----------------------------------------------------------------------------------------------
  // Gate 1 (In-band peer routing: fetch, XMLHttpRequest, EventSource, WebSocket).
  const ROUTES = cfg.routes.map((r) => {
    const base = new RealURL(r.base), p = base.pathname.replace(/\/+$/, "");
    return { name: r.name, origin: base.origin, pathPrefix: p };
  });
  const routeOf = (u) => {
    try {
      const p = new RealURL(String(u), W.location.href);
      if (p.protocol === "ws:") p.protocol = "http:";
      else if (p.protocol === "wss:") p.protocol = "https:";
      return ROUTES.find((r) => r.origin === p.origin && (r.pathPrefix === "" || p.pathname === r.pathPrefix || p.pathname.startsWith(r.pathPrefix + "/"))) || null;
    } catch { return null; }
  };
  const isLocal = (u) => { try { const p = new RealURL(String(u), W.location.href); return p.origin === cfg.appOrigin || p.protocol === "data:" || p.protocol === "blob:"; } catch { return false; } };
  // Bytes cross the switch as base64. A Chromium without the native functions goes through a string of one character for each byte.
  const rawAtob = W.atob.bind(W), rawBtoa = W.btoa.bind(W), rawFromCharCodes = Function.prototype.apply.bind(String.fromCharCode, null);
  const fromBase64 = typeof RealUint8Array.fromBase64 === "function" ? RealUint8Array.fromBase64.bind(RealUint8Array) : (b64) => {
    const s = rawAtob(b64), bytes = new RealUint8Array(s.length);
    for (let i = 0; i < s.length; i++) bytes[i] = rawStrCharCodeAt(s, i);
    return bytes;
  };
  const toBase64 = typeof RealUint8Array.prototype.toBase64 === "function" ? Function.prototype.call.bind(RealUint8Array.prototype.toBase64) : (bytes) => {
    let s = "";
    const total = rawByteLength(bytes);
    for (let from = 0, left; (left = total - from) > 0; from += 0x8000) {
      const n = left < 0x8000 ? left : 0x8000;
      const chunk = { __proto__: null, length: n }; // No array: a page can put a setter on the prototype's `0`.
      for (let i = 0; i < n; i++) chunk[i] = bytes[from + i];
      s += rawFromCharCodes(chunk);
    }
    return rawBtoa(s);
  };
  /** The base64 of an ArrayBuffer, or of the part of one that a view covers. */
  const b64Of = (data) => toBase64(rawIsView(data) ? new RealUint8Array(data.buffer, data.byteOffset, data.byteLength) : new RealUint8Array(data));
  const bytesOf = (b) => b && "bytes" in b ? fromBase64(b.bytes) : enc.encode(b && "text" in b ? b.text : "");
  const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);
  const conns = new Map();
  let nextConnId = 1, pendingWork = 0;
  W.__tearDefer = (fn) => {
    pendingWork += 1;
    rawSetTimeout(() => {
      try { fn(); } finally { pendingWork -= 1; }
    }, 0);
  };
  const track = (p) => { pendingWork++; return Promise.resolve(p).finally(() => { pendingWork--; }); };
  const out = (conn, to, m) => report({ t: "msg", conn, to, m });
  const openConn = (to, m, handler) => { const id = nextConnId++; conns.set(id, handler); out(id, to, m); if (typeof topRoot.__tearActiveYieldBoot === "function") topRoot.__tearActiveYieldBoot(); return id; };
  const fire = (target, ev) => {
    const h = target["on" + ev.type];
    if (typeof h === "function") { try { rawApply(h, target, [ev]); } catch (e) { failure(e); } }
    target.dispatchEvent(ev);
  };

  function wrapSwitchResponse(rawBytes, status, rh, url) {
    const res = new RealResponse(rawBytes, { status, headers: rh });
    define(res, "url", url);
    if (rawBytes !== null) {
      let consumed = false;
      const take = () => { if (consumed || res.bodyUsed) return Promise.reject(new TypeError("Body already used")); consumed = true; void res.body?.cancel(); return Promise.resolve(rawBytes); };
      res.arrayBuffer = () => take().then((b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
      res.bytes = () => take().then((b) => b.slice());
      res.text = () => take().then((b) => dec.decode(b));
      res.json = () => take().then((b) => JSON.parse(dec.decode(b)));
      res.clone = () => { if (consumed || res.bodyUsed) throw new TypeError("Body already used"); return wrapSwitchResponse(rawBytes.slice(), status, new RealHeaders(rh), url); };
    }
    return res;
  }

  // Text goes out as Unicode, as in Chromium: half a surrogate pair becomes U+FFFD.
  async function encodeBody(body, headers) {
    if (body == null) return { body: null, headers };
    if (isCrossFormData(body)) {
      const f = cryptoApi.encodeFD(body), h = new RealHeaders(headers);
      if (!h.has("content-type")) h.set("content-type", f.ct);
      return { body: { bytes: b64Of(await f.blob.arrayBuffer()) }, headers: h };
    }
    if (typeof body === "string") return { body: { text: wellFormed(body) }, headers };
    if (isCrossURLSearchParams(body)) return { body: { text: uspText(body) }, headers };
    if (isCrossBlob(body)) return { body: { bytes: b64Of(await body.arrayBuffer()) }, headers };
    if (isCrossArrayBuffer(body) || rawIsView(body)) return { body: { bytes: b64Of(body) }, headers };
    if (isCrossReadableStream(body)) {
      const r = body.getReader(), chunks = [];
      for (;;) { const { done, value } = await r.read(); if (done) break; chunks.push(rawIsView(value) ? new RealUint8Array(value.buffer, value.byteOffset, value.byteLength) : new RealUint8Array(value)); }
      return { body: { bytes: b64Of(await new RealBlob(chunks).arrayBuffer()) }, headers };
    }
    return { body: { text: wellFormed(String(body)) }, headers };
  }

  W.fetch = function fetch(input, init) {
    const isReq = isCrossRequest(input);
    const origUrl = isReq ? input.url : (typeof input === "string" ? input : isCrossURL(input) ? input.href : String(input));
    const resolvedIn = isReq ? input : resolveBlobUrl(input);
    const rawBody = init && "body" in init ? init.body : null;
    const reqInit = !isReq && isCrossFormData(rawBody) ? Object.assign({}, init, { body: undefined }) : init;
    const req = isReq ? input : new RealRequest(resolvedIn, reqInit);
    const url = req.url, route = routeOf(url);
    if (route === null) {
      if (isLocal(url)) {
        const virt = blobRevMap.get(url) || (blobMap.has(origUrl) ? origUrl : null);
        return rawFetch(resolvedIn, init).then((res) => {
          const v = virt || blobRevMap.get(res.url);
          if (v) define(res, "url", v);
          return res;
        });
      }
      escape("fetch", req.method + " " + url); return Promise.reject(new TypeError("Failed to fetch: " + url));
    }
    const signal = (init && init.signal) || req.signal;
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) { reject(signal.reason || new DOMException("Aborted", "AbortError")); return; }
      let connId = null, ctrl = null, headDone = false, done = false;
      const cleanup = () => { if (signal) signal.removeEventListener("abort", onAbort); };
      const onAbort = () => {
        if (done) return; done = true; cleanup();
        if (connId !== null) { conns.delete(connId); out(connId, route.name, { kind: "reset", reason: "aborted" }); }
        const err = signal.reason || new DOMException("Aborted", "AbortError");
        if (!headDone) reject(err); else if (ctrl) try { ctrl.error(err); } catch {}
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      const bodyP = isReq && !(init && "body" in init) && req.body ? req.arrayBuffer().then((b) => encodeBody(b, req.headers)) : encodeBody(rawBody, req.headers);
      track(bodyP).then(({ body, headers }) => {
        if (done) return;
        const hMap = {}; new RealHeaders(headers).forEach((v, k) => { hMap[k] = v; });
        connId = openConn(route.name, { kind: "request", method: req.method, url, headers: hMap, body }, {
          waiting: () => !headDone && !done,
          deliver(m) {
            if (done) return;
            if (m.kind === "response") {
              headDone = true;
              const rh = new RealHeaders();
              for (const [k, v] of Array.isArray(m.headers) ? m.headers : Object.entries(m.headers || {})) {
                if (k.toLowerCase() === "set-cookie") continue;
                for (const item of Array.isArray(v) ? v : [v]) rh.append(k, String(item));
              }
              if (m.stream && !NULL_BODY_STATUS.has(m.status)) {
                const stream = new RealReadableStream({
                  start(c) { ctrl = c; if (m.body && (m.body.text || m.body.bytes)) c.enqueue(bytesOf(m.body)); },
                  cancel() { done = true; cleanup(); conns.delete(connId); out(connId, route.name, { kind: "reset", reason: "cancelled" }); },
                });
                const res = new RealResponse(stream, { status: m.status, headers: rh });
                define(res, "url", url);
                resolve(res);
              } else {
                done = true; cleanup(); conns.delete(connId);
                const rawBytes = NULL_BODY_STATUS.has(m.status) ? null : bytesOf(m.body);
                resolve(wrapSwitchResponse(rawBytes, m.status, rh, url));
              }
            } else if (m.kind === "chunk" && ctrl) { ctrl.enqueue(bytesOf(m.body)); }
            else if (m.kind === "end") { done = true; cleanup(); conns.delete(connId); if (ctrl) try { ctrl.close(); } catch {} }
            else if (m.kind === "reset") {
              done = true; cleanup(); conns.delete(connId);
              const err = new TypeError("Network error: " + (m.reason || "reset"));
              if (!headDone) reject(err); else if (ctrl) try { ctrl.error(err); } catch {}
            }
          },
        });
      }, (e) => { done = true; cleanup(); reject(e); });
    });
  };

  // What XMLHttpRequest reads out of a content type; Chromium takes text/xml when there is none.
  const MIME_ESSENCE = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+$/;
  const MIME_PARAM_CHARSET = /^\s*charset\s*=\s*"?([^"\s]+)/i;
  const mimeOf = (s) => {
    const parts = rawStrSplit(String(s || ""), ";");
    const essence = rawStrLower(rawStrTrim(parts[0] || ""));
    let charset = "";
    for (let i = 1; i < parts.length; i++) {
      const m = rawReExec(MIME_PARAM_CHARSET, parts[i]);
      if (m !== null) { charset = m[1]; break; }
    }
    return { essence: reTest(MIME_ESSENCE, essence) ? essence : "text/xml", charset };
  };
  // A type overrideMimeType() takes: every parameter needs a value, and only spaces and tabs can stand around it.
  const MEDIA_TYPE = /^[ \t]*[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+[ \t]*(;[ \t]*[\w!#$%&'*+.^`{|}~\x7f-]+[ \t]*=[ \t]*([\w!#$%&'*+.^`{|}~\x7f-]+|"(\\[^]|[^"\\])*")[ \t]*)*$/;
  // Chromium's FindCharsetInMediaType stops immediately when "charset" sits at raw index 0.
  const CHARSET_AT_ZERO = /^charset/i;
  // A charset in a type the page gives, as Chromium looks for one: also inside quotes, and no further than an empty one.
  const CHARSET = /([\0- ;]charset[\0- ]*=[\0- "']*)([^\0- "';]*)/gi;
  const withUTF8 = (type) => {
    if (reTest(CHARSET_AT_ZERO, type)) return type;
    let more = true;
    return reReplace(CHARSET, type, (m) => (more &&= m[2] !== "") ? m[1] + "UTF-8" : m[0]);
  };
  const XML_TYPE = /^(text|application)\/xml$|[^/]\+xml$/;
  // Browsers know these encodings but don't decode them: a whole body becomes one U+FFFD. TextDecoder refuses the names.
  const REPLACEMENT = /^[\t\n\f\r ]*(csiso2022kr|hz-gb-2312|iso-2022-(cn(-ext)?|kr)|replacement)[\t\n\f\r ]*$/i;
  /** Decodes chunks in the encoding of that name, or null if there's none. With `inText`, the text itself named it, so it can't be UTF-16. */
  const decoderOf = (name, inText = false) => {
    if (reTest(REPLACEMENT, name)) { let read = false; return (bytes) => read || !bytes?.length ? "" : (read = true, "\ufffd"); }
    let d;
    try { d = new RealTextDecoder(name); } catch { return null; }
    const utf16 = reTest(/^utf-16/, rawEncoding(d));
    if (utf16 && inText) return decoderOf("utf-8");
    // Chromium drops half a UTF-16 character at the end, where a flushed TextDecoder gives U+FFFD.
    return (bytes, ended) => rawDecode(d, bytes, { stream: utf16 || !ended });
  };
  /** The encoding of a byte order mark, which overrides every other one. */
  const markOf = (b) => b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? "utf-8" : b[0] === 0xff && b[1] === 0xfe ? "utf-16le" : b[0] === 0xfe && b[1] === 0xff ? "utf-16be" : "";
  /** One character for each byte from `from` to `to`, to look for markup in. */
  const latin1 = (bytes, from, to) => rawDecode(new RealTextDecoder("latin1"), new RealUint8Array(rawBuffer(bytes), rawByteOffset(bytes) + from, to - from));
  // The encoding in an XML declaration, which HTML can have too. Only the first `encoding` counts, even if it has no value.
  const XML_ENCODING = /^<\?xml[^>]*?encoding(?:[^!-\x7f]*=[^!-\x7f]*(["'])([^\t\n\f\r >]*?)\1)?/;

  // The pieces of HTML a `<meta>` is looked for in. A chunk can end inside any of them, and then none of these match.
  const HTML_TEXT = /[^<]*/y;
  const HTML_TOKEN = /<(?![a-z!/?]|$)|<!--(?:-?>|[^]*?--!?>)|<(?:!(?!--)|\?|\/[^a-z>])[^>]*>|<\/>|<(\/?)([a-z][^\t\n\f\r />]*)/iy;
  const HTML_ATTR = /[\t\n\f\r /]*(?:(>)|([^\t\n\f\r />][^\t\n\f\r />=]*)(?=[\t\n\f\r />=])(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|(?![\t\n\f\r "'])([^\t\n\f\r >]*))|(?![\t\n\f\r ]*=)))/y;
  const RAW_MARK = /<!--(-*>)?|-->|<(\/?)([a-z]+)(?=[\t\n\f\r />])/gi;
  const RAW_TAG = /^(iframe|noembed|noframes|script|style|textarea|title|xmp)$/;
  const HEAD_TAG = /^(base|link|meta|noscript|object|script|style|title)$/;
  const META_CHARSET = /charset[\0- ]*=[\0- ]*(?:"([^"]*)"|'([^']*)'|([^\0- "';]*))/i;
  /** Where the end tag of the `tag` element whose text starts at `at` is, or -1. */
  const rawTextEnd = (s, at, tag) => {
    // Inside `<!--` in a script, `<script>` opens one that `</script>` closes first.
    let comment = false, nested = false;
    RAW_MARK.lastIndex = at;
    for (let m; (m = rawReExec(RAW_MARK, s)) !== null;) {
      if (m[3] === undefined) { comment = m[0] !== "-->" && m[1] === undefined; nested &&= comment; }
      else if (rawStrLower(m[3]) !== tag) continue;
      else if (m[2] === "") nested = comment && tag === "script";
      else if (nested) nested = false;
      else return m.index;
    }
    return -1;
  };
  /** The encoding a `<meta>` names. */
  const metaCharset = (attrs) => {
    let charset, content = "", pragma = false;
    for (let i = 0; i < attrs.length; i++) {
      const a = attrs[i], name = rawStrLower(a[2]);
      let value = a[3] ?? a[4] ?? a[5] ?? "";
      if (rawStrIncludes(value, "&")) value = rawGetAttribute(rawQuery(rawParse(new RealDOMParser(), "<p " + a[0] + ">", "text/html"), "p"), name);
      if (name === "charset") charset = value;
      else if (name === "http-equiv") pragma ||= rawStrLower(value) === "content-type";
      else if (name === "content") { const m = rawReExec(META_CHARSET, value); content = m === null ? "" : m[1] ?? m[2] ?? m[3]; }
    }
    const name = charset ?? (pragma ? content : "");
    return reTest(/^[\t\n\f\r ]*x-user-defined[\t\n\f\r ]*$/i, name) ? "windows-1252" : name;
  };
  /**
   * Looks for a `<meta>` that names an encoding where Chromium does: all through the head, and after it in the first 1024 characters.
   * Takes the page's bytes in chunks, and gives the decoder, null if there's none, or undefined until it knows.
   */
  const metaScanner = () => {
    let s = "", at = 0, past = 0, head = true, raw = "";
    const next = (re) => { re.lastIndex = at; const m = rawReExec(re, s); if (m !== null) at = re.lastIndex; return m; };
    const scan = (text) => {
      s = rawStrSlice(s, at) + text; past += at; at = 0;
      for (;;) {
        if (raw === "") next(HTML_TEXT);
        else { const end = rawTextEnd(s, at, raw); if (end >= 0) { at = end; raw = ""; } }
        if (!head && past + (raw === "" ? at : s.length) >= 1024) return null;
        const start = at, attrs = [], token = raw === "" ? next(HTML_TOKEN) : null;
        if (token === null) return undefined;
        if (token[2] === undefined) continue;
        let a;
        while ((a = next(HTML_ATTR)) !== null && a[1] === undefined) attrs[attrs.length] = a;
        if (a === null) { at = start; return undefined; }
        const tag = rawStrLower(token[2]), opens = token[1] === "";
        if (opens && tag === "plaintext") return null;
        if (opens && tag === "meta") {
          const found = decoderOf(metaCharset(attrs), true);
          if (found !== null) return found;
        }
        if (opens && reTest(RAW_TAG, tag)) raw = tag;
        if (!reTest(HEAD_TAG, tag) && !(opens && (tag === "html" || tag === "head"))) head = false;
      }
    };
    // Most pages are settled near their start, so they're read in parts, each four times as long as the one before.
    // Only a part that ends inside its chunk counts for that, or a long chunk after many short ones would be read whole.
    let size = 1024;
    return (chunk) => {
      let found;
      for (let from = 0, to; found === undefined && from < chunk.length; from = to) {
        to = from + size;
        if (to < chunk.length) size *= 4;
        else to = chunk.length;
        found = scan(latin1(chunk, from, to));
      }
      return found;
    };
  };
  /** The content type and size of a request body, as `[type, bytes]`; a type is only sent if the page set none. */
  const bodyInfo = (body) => {
    if (isCrossURLSearchParams(body)) return ["application/x-www-form-urlencoded;charset=UTF-8", enc.encode(uspText(body)).length];
    if (isCrossBlob(body)) return [body.type, body.size];
    if (isCrossArrayBuffer(body) || rawIsView(body)) return ["", body.byteLength];
    if (isCrossReadableStream(body)) return ["", 0];
    return ["text/plain;charset=UTF-8", enc.encode(String(body)).length];
  };
  /** The text and content type XMLHttpRequest sends for a document. Chromium gives a bare `new Document()` no type. */
  const documentBody = (doc) => {
    const xml = new XMLSerializer();
    if (doc.contentType !== "text/html") return [xml.serializeToString(doc), objTag(doc) === "[object Document]" ? "" : "application/xml;charset=UTF-8"];
    return [[...doc.childNodes].map((n) => n.outerHTML || xml.serializeToString(n)).join(""), "text/html;charset=UTF-8"];
  };
  const progressEvent = (type, loaded, total, known = total > 0) => {
    const lengthComputable = known && loaded <= total;
    return new ProgressEvent(type, { lengthComputable, loaded, total: lengthComputable ? total : 0 });
  };
  const XHR_UPLOAD_EVENTS = ["loadstart", "progress", "abort", "error", "load", "timeout", "loadend"];
  const XHR_TYPES = new Set(["", "arraybuffer", "blob", "document", "json", "text"]);
  const XHR_STATES = { UNSENT: 0, OPENED: 1, HEADERS_RECEIVED: 2, LOADING: 3, DONE: 4 };

  /** Follows Chromium in what a page can see: states, events, response types and what is refused when. */
  class TearXHR extends EventTarget {
    constructor() {
      super(); this.readyState = 0; this.timeout = 0; this._cred = false; this.upload = new EventTarget();
      this.onreadystatechange = null;
      for (const t of XHR_UPLOAD_EVENTS) { this["on" + t] = null; this.upload["on" + t] = null; }
      // Track active upload listeners (including { once } and { signal }) so reused XHRs match Chromium's carryover.
      const upMap = new Map();
      const dropUp = (k, fn) => {
        const map = upMap.get(k);
        if (!map) return;
        const clean = map.get(fn);
        if (clean) { map.delete(fn); if (map.size === 0) upMap.delete(k); clean(); }
      };
      this.upload.addEventListener = (t, fn, opts) => {
        if (fn == null || (typeof fn !== "function" && typeof fn !== "object")) return rawEtAdd(this.upload, t, fn, opts);
        const obj = opts != null && typeof opts === "object";
        const sig = obj ? opts.signal : null;
        if (sig && sig.aborted) return rawEtAdd(this.upload, t, fn, opts);
        const cap = typeof opts === "boolean" ? opts : Boolean(obj && opts.capture);
        const k = String(t) + "\0" + (cap ? "1" : "0");
        let map = upMap.get(k);
        const fresh = !map || !map.has(fn);
        const once = Boolean(obj && opts.once);
        const onFire = fresh && once ? () => dropUp(k, fn) : null;
        const onAbort = fresh && sig ? () => dropUp(k, fn) : null;
        if (onFire) rawEtAdd(this.upload, t, onFire, { capture: cap, once: true });
        try {
          const res = rawEtAdd(this.upload, t, fn, opts);
          if (fresh) {
            if (!map) upMap.set(k, map = new Map());
            map.set(fn, () => {
              if (onFire) rawEtRem(this.upload, t, onFire, cap);
              if (onAbort) rawEtRem(sig, "abort", onAbort);
            });
            if (onAbort) rawEtAdd(sig, "abort", onAbort, { once: true });
          }
          return res;
        } catch (e) {
          if (onFire) rawEtRem(this.upload, t, onFire, cap);
          throw e;
        }
      };
      this.upload.removeEventListener = (t, fn, opts) => {
        const cap = typeof opts === "boolean" ? opts : Boolean(opts && opts.capture);
        dropUp(String(t) + "\0" + (cap ? "1" : "0"), fn);
        return rawEtRem(this.upload, t, fn, opts);
      };
      this._upWatched = () => {
        if (upMap.size > 0) return true;
        for (const t of XHR_UPLOAD_EVENTS) if (typeof this.upload["on" + t] === "function") return true;
        return false;
      };
      this._up = [0, 0];
      this._h = new RealHeaders(); this._type = ""; this._override = null;
      this._req = null; // The request in flight: { conn, to, tm, local, up }; `up` has the numbers for an event that ends the upload early.
      this._clear();
    }
    _clear() {
      this.status = 0; this.statusText = ""; this.responseURL = ""; this._rh = new RealHeaders();
      this._chunks = []; this._loaded = 0; this._total = 0; this._text = ""; this._dec = null; this._meta = null; this._memo = null;
    }
    /** Forgets the request in flight; with a `reason`, its peer is told. */
    _drop(reason) {
      const req = this._req; this._req = null;
      if (req === null) return;
      if (req.tm !== null) W.clearTimeout(req.tm);
      if (req.local !== null && reason !== null) req.local.abort();
      if (req.conn !== null) { conns.delete(req.conn); if (reason !== null) out(req.conn, req.to, { kind: "reset", reason }); }
    }
    _state(n) { this.readyState = n; fire(this, new Event("readystatechange")); }
    _progress(type) { fire(this, progressEvent(type, this._loaded, this._total)); }
    _mime() {
      const own = mimeOf(this._rh.get("content-type"));
      if (this._override === null) return own;
      const found = reTest(CHARSET_AT_ZERO, this._override) ? null : reMatchAll(CHARSET, this._override)[0];
      return { essence: mimeOf(this._override).essence, charset: (found && found[2]) || own.charset };
    }

    get responseType() { return this._type; }
    set responseType(v) {
      if (this.readyState >= 3) throw new DOMException("The response type cannot be set if the object's state is LOADING or DONE.", "InvalidStateError");
      if (XHR_TYPES.has(String(v))) this._type = String(v);
    }
    get withCredentials() { return this._cred; }
    set withCredentials(v) {
      if (this.readyState > 1 || this._req !== null) throw new DOMException("The value may only be set if the object's state is UNSENT or OPENED.", "InvalidStateError");
      this._cred = Boolean(v);
    }
    overrideMimeType(mime) {
      if (this.readyState >= 3) throw new DOMException("MimeType cannot be overridden when the state is LOADING or DONE.", "InvalidStateError");
      const type = String(mime);
      this._override = reTest(MEDIA_TYPE, type) ? type : "application/octet-stream";
    }
    get responseText() {
      if (this._type !== "" && this._type !== "text") throw new DOMException("The value is only accessible if the object's 'responseType' is '' or 'text' (was '" + this._type + "').", "InvalidStateError");
      return this._text;
    }
    get responseXML() {
      if (this._type !== "" && this._type !== "document") throw new DOMException("The value is only accessible if the object's 'responseType' is '' or 'document' (was '" + this._type + "').", "InvalidStateError");
      return this._document();
    }
    get response() {
      if (this._type === "" || this._type === "text") return this._text;
      if (this._type === "document") return this._document();
      if (this.readyState !== 4 || this.status === 0) return null;
      if (this._type === "json") { try { return JSON.parse(dec.decode(this._bytes())); } catch { return null; } }
      if (this._memo === null) this._memo = this._type === "blob" ? new RealBlob(this._chunks, { type: this._mime().essence }) : this._bytes().buffer;
      return this._memo;
    }
    _bytes() {
      const all = new RealUint8Array(this._loaded);
      for (let i = 0, off = 0; i < this._chunks.length; off += this._chunks[i++].length) rawSetBytes(all, this._chunks[i], off);
      return all;
    }
    _document() {
      if (this.readyState !== 4 || this.status === 0) return null; // An empty body can be a document; a failed request has none.
      if (this._memo === null) {
        const { essence } = this._mime(), html = essence === "text/html";
        // Without a type, `responseXML` is for XML only.
        if (html ? this._type === "" : !reTest(XML_TYPE, essence)) return null;
        const as = html || reTest(/^(text\/xml|application\/xhtml\+xml|image\/svg\+xml)$/, essence) ? essence : "application/xml";
        const doc = rawParse(new RealDOMParser(), this._text, as);
        this._memo = { doc: !html && rawQuery(doc, "parsererror") !== null ? null : doc };
      }
      return this._memo.doc;
    }

    open(method, url) {
      const m = String(method);
      if (reTest(/[^\0-\xff]/, m)) throw new TypeError("Failed to execute 'open' on 'XMLHttpRequest': String contains non ISO-8859-1 code point.");
      if (!reTest(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/, m)) throw new DOMException("Failed to execute 'open' on 'XMLHttpRequest': '" + m + "' is not a valid HTTP method.", "SyntaxError");
      const u = new RealURL(String(url), W.location.href); u.hash = "";
      this._drop("aborted"); this._clear();
      this._m = m.toUpperCase(); this._u = u.href; this._h = new RealHeaders();
      if (this.readyState !== 1) this._state(1);
    }
    setRequestHeader(k, v) {
      if (this.readyState !== 1 || this._req !== null) throw new DOMException("Failed to execute 'setRequestHeader' on 'XMLHttpRequest': The object's state must be OPENED.", "InvalidStateError");
      this._h.append(k, String(v));
    }
    getResponseHeader(k) {
      const name = String(k);
      if (reTest(/[^\0-\xff]/, name)) throw new TypeError("Failed to execute 'getResponseHeader' on 'XMLHttpRequest': String contains non ISO-8859-1 code point.");
      try { return this._rh.get(name); } catch { return null; } // Not a header name.
    }
    getAllResponseHeaders() { return [...this._rh].map(([k, v]) => k + ": " + v + "\r\n").join(""); }
    abort() {
      if (this._req !== null) this._fail("abort", "aborted");
      if (this.readyState === 4) { this.readyState = 0; this._clear(); }
    }

    send(body) {
      if (this.readyState !== 1 || this._req !== null) throw new DOMException("Failed to execute 'send' on 'XMLHttpRequest': The object's state must be OPENED.", "InvalidStateError");
      // Aborted in its own `loadstart`, a request uses the upload state carried from initialization or the prior request.
      const route = routeOf(this._u), req = this._req = { conn: null, to: route === null ? null : route.name, tm: null, local: null, up: this._up };
      this._progress("loadstart");
      if (this._req !== req) return;
      req.up = null;
      if (route === null) {
        if (isLocal(this._u)) { this._sendLocal(req, body); return; }
        escape("XMLHttpRequest", this._u); this._fail("error", null); return;
      }
      if (this._m === "GET" || this._m === "HEAD") body = null;
      let size = 0, watchedUp = false;
      if (body == null) {
        this._up = null;
      } else {
        let type;
        if (isCrossDocument(body)) { [body, type] = documentBody(body); size = enc.encode(body).length; }
        else if (isCrossFormData(body)) { const f = cryptoApi.encodeFD(body); body = f.blob; type = f.ct; size = body.size; }
        else [type, size] = bodyInfo(body);
        // Text goes out as UTF-8, and Chromium says so in the page's own type too. A Blob's type is never in capitals.
        const own = this._h.get("content-type");
        if (own !== null) type = rawStrEndsWith(type, "UTF-8") ? withUTF8(own) : own;
        if (type) this._h.set("content-type", type);
        watchedUp = this._upWatched();
        if (!watchedUp) this._up = null;
        req.up = this._up ?? [0, 0]; fire(this.upload, progressEvent("loadstart", 0, size, true));
        if (this._req !== req) return;
      }
      if (this.timeout > 0) req.tm = W.setTimeout(() => { req.tm = null; if (this._req === req) this._fail("timeout", "timeout"); }, this.timeout);
      track(encodeBody(body, this._h)).then(({ body: encB, headers }) => {
        if (this._req !== req) return;
        const hMap = {}; new RealHeaders(headers).forEach((v, k) => { hMap[k] = v; });
        req.conn = openConn(route.name, { kind: "request", method: this._m, url: this._u, headers: hMap, body: encB }, {
          waiting: () => this.readyState < 2,
          deliver: (m) => {
            if (m.kind === "response") {
              const rh = new RealHeaders();
              for (const [k, v] of Array.isArray(m.headers) ? m.headers : Object.entries(m.headers || {})) {
                for (const item of Array.isArray(v) ? v : [v]) rh.append(k, String(item));
              }
              this._receive(req, m.status, "", rh, bytesOf(m.body), !m.stream);
            } else if (m.kind === "chunk") this._data(req, bytesOf(m.body));
            else if (m.kind === "end") this._end(req);
            else if (m.kind === "reset") this._fail("error", null);
          },
        });
        // The whole body has left with the request.
        if (size === 0) return; // Chromium reports no progress on an empty body, nor its load.
        if (watchedUp) this._up = [size, size];
        req.up = [size, size]; fire(this.upload, progressEvent("progress", size, size));
        if (this._req !== req) return;
        req.up = null;
        for (const t of ["load", "loadend"]) fire(this.upload, progressEvent(t, size, size));
      });
    }
    /** The app's own files, `data:` and `blob:` URLs: read by the real one, seen as any other response. */
    _sendLocal(req, body) {
      const x = req.local = new RealXHR(); x.open(this._m, resolveBlobUrl(this._u)); x.responseType = "arraybuffer";
      this._h.forEach((v, k) => { x.setRequestHeader(k, v); });
      x.onload = () => {
        if (this._req !== req) return;
        const rh = new RealHeaders();
        for (const line of x.getAllResponseHeaders().split("\r\n")) { const c = line.indexOf(":"); if (c > 0) rh.append(line.slice(0, c), line.slice(c + 1).trim()); }
        this._receive(req, x.status, x.statusText, rh, new RealUint8Array(x.response), true);
      };
      x.onerror = () => { if (this._req === req) this._fail("error", null); };
      x.send(body);
    }
    _receive(req, status, statusText, rh, bytes, whole) {
      rh.delete("set-cookie"); rh.delete("set-cookie2");
      this.status = status; this.statusText = statusText; this.responseURL = this._u; this._rh = rh;
      const length = rh.get("content-length"); this._total = length !== null && reTest(/^\d+$/, length) ? Number(length) : this._u.startsWith("data:") ? bytes.length : 0;
      this._state(2);
      this._data(req, bytes);
      if (whole) this._end(req);
    }
    _decode(ended, bytes) {
      if (this._type !== "" && this._type !== "text" && this._type !== "document") return;
      if (this._dec === null) {
        // Chromium waits for 3 bytes before decoding, so a mark split over chunks is seen.
        if (!ended && this._loaded < 3) return;
        bytes = this._bytes();
        const { essence, charset } = this._mime();
        this._dec = decoderOf(markOf(bytes) || charset);
        if (this._dec === null) {
          // Without a mark or a charset, XML and HTML name their own. Chromium waits for 8 bytes, and for the whole declaration.
          const html = this._type === "document" && essence === "text/html", named = html || (this._type !== "text" && reTest(XML_TYPE, essence));
          if (named && !ended && this._loaded < 8) return;
          const start = named && this._loaded >= 8 ? latin1(bytes, 0, 6) : "";
          // UTF-16 shows in the first bytes, and then a `<meta>` doesn't count.
          const utf16 = start === "<\0?\0x\0" ? "utf-16le" : start === "\0<\0?\0x" ? "utf-16be" : "";
          let declared = null;
          if (rawStrSlice(start, 0, 5) === "<?xml") {
            let end = 5;
            while (end < bytes.length && bytes[end] !== 0x3e) end++;
            if (end < bytes.length) declared = rawReExec(XML_ENCODING, latin1(bytes, 0, end));
            else if (!ended) return;
          }
          this._dec = (declared !== null && declared[2] !== undefined && decoderOf(declared[2], true)) || decoderOf(utf16 || "utf-8");
          if (html && utf16 === "") this._meta = metaScanner();
        }
      }
      if (this._meta !== null && bytes !== undefined) {
        const found = this._meta(bytes);
        if (found !== undefined) this._meta = null;
        // What came before the chunk with the `<meta>` stays as it was read, as in Chromium.
        if (found) this._dec = found;
      }
      this._text += this._dec(bytes, ended);
    }
    _data(req, bytes) {
      if (this._req !== req || bytes.length === 0) return;
      this._chunks[this._chunks.length] = bytes; this._loaded += bytes.length; this.readyState = 3;
      this._decode(false, bytes);
      this._state(3);
      if (this._req === req) this._progress("progress");
    }
    _end(req) {
      if (this._req !== req) return;
      this._drop(null);
      this._decode(true);
      this._state(4);
      if (this.readyState !== 4) return; // Aborted or opened again meanwhile.
      this._progress("load"); this._progress("loadend");
    }
    _fail(type, reason) {
      const { up } = this._req;
      this._drop(reason); this._clear();
      this._state(4);
      if (this.readyState !== 4) return;
      if (up !== null) { fire(this.upload, progressEvent(type, ...up)); fire(this.upload, progressEvent("loadend", ...up)); }
      this._progress(type); this._progress("loadend");
    }
  }
  for (const [k, v] of Object.entries(XHR_STATES)) { define(TearXHR, k, v); define(TearXHR.prototype, k, v); }
  W.XMLHttpRequest = TearXHR;

  const ES_COMMA = /(?:"(?:\\.?|[^"\\])*(?:"|$)|[^,"])+/g;
  const ES_OWN = /^[^ \t;(]*/;
  const ES_PARAM = /;[ \t]*([^;=]*)(?:=[ \t]*(?:"((?:\\.?|[^"\\])*)(?:"[^;]*|$)|([^;]*)))?/g;
  const ES_UNESCAPE = /\\(.)/g;
  const utf8Fatal = new RealTextDecoder("utf-8", { fatal: true });

  /** Whether Chromium takes a Content-Type for an event stream: the last type counts, with no charset or utf-8. */
  function isEventStream(header) {
    let type = "", charset = "";
    // Cut at commas, then at semicolons, but not inside quotes. A quote left open can end in a lone backslash.
    for (const vm of reMatchAll(ES_COMMA, header)) {
      const value = trimHT(vm[0]);
      const own = rawStrLower(rawReExec(ES_OWN, value)[0]); let found;
      if (!rawStrIncludes(own, "/") || value === "*/*") continue;
      for (const pm of reMatchAll(ES_PARAM, value)) {
        const name = pm[1], quoted = pm[2], plain = pm[3];
        // The first charset counts. One with nothing after the `=` is no charset, but `""` is.
        if (rawStrLower(name) === "charset" && found === undefined) {
          found = quoted === undefined ? trimHT(plain || "") || undefined : trimHT(reReplace(ES_UNESCAPE, quoted, (m) => m[1]));
        }
      }
      // The same type again keeps the charset it had.
      charset = found === undefined && own === type ? charset : found || ""; type = own;
    }
    if (type !== "text/event-stream") return false;
    // Chromium takes a charset whose bytes aren't UTF-8, such as a lone \xa0, for none at all.
    const rawBytes = new RealUint8Array(charset.length);
    for (let i = 0; i < charset.length; i++) rawBytes[i] = rawStrCharCodeAt(charset, i) & 0xff;
    try { rawDecode(utf8Fatal, rawBytes); } catch { return true; }
    return charset === "" || rawStrLower(charset) === "utf-8";
  }

  class TearEventSource extends EventTarget {
    constructor(url, opts) {
      super(); this.url = new RealURL(String(url), W.location.href).href; this.readyState = 0;
      this.withCredentials = Boolean(opts && opts.withCredentials);
      this.onopen = null; this.onmessage = null; this.onerror = null;
      this._lastId = ""; this._retry = 3000; this._conn = null; this._tm = null;
      this._route = routeOf(this.url);
      if (this._route === null) {
        escape("EventSource", this.url); this.readyState = 2;
        queueMicrotask(() => fire(this, new Event("error")));
        return;
      }
      this._connect();
    }
    _connect() {
      if (this.readyState === 2) return;
      this._dec = new TextDecoder(); this._buf = ""; this._cr = false;
      this._data = []; this._type = ""; this._nextId = this._lastId;
      const headers = { accept: "text/event-stream" }; if (this._lastId) headers["last-event-id"] = this._lastId;
      this._conn = openConn(this._route.name, { kind: "request", method: "GET", url: this.url, headers, body: null }, {
        waiting: () => this.readyState === 0,
        deliver: (m) => {
          if (this.readyState === 2) return;
          if (m.kind === "response") {
            const type = (Array.isArray(m.headers) ? m.headers : Object.entries(m.headers || {})).filter(([k]) => k.toLowerCase() === "content-type").map(([, v]) => v).join(", ");
            if (m.status !== 200 || !isEventStream(type)) { this._fail(); return; }
            this.readyState = 1; fire(this, new Event("open"));
            if (m.body && (m.body.text || m.body.bytes)) this._feed(this._dec.decode(bytesOf(m.body), { stream: true }));
            if (!m.stream) this._reconnect();
          } else if (m.kind === "chunk") { this._feed(this._dec.decode(bytesOf(m.body), { stream: true })); }
          else if (m.kind === "end" || m.kind === "reset") { this._reconnect(); }
        },
      });
    }
    _feed(s) {
      if (s === "") return;
      if (this._cr && s[0] === "\n") s = rawStrSlice(s, 1); // The rest of a CRLF cut between two chunks.
      this._cr = rawStrEndsWith(s, "\r");
      this._buf += reReplace(/\r\n?/g, s, () => "\n");
      for (let i; this.readyState === 1 && (i = this._buf.indexOf("\n")) >= 0; ) {
        const line = rawStrSlice(this._buf, 0, i); this._buf = rawStrSlice(this._buf, i + 1);
        if (line === "") this._dispatch(); else this._field(line);
      }
    }
    _field(line) {
      const c = line.indexOf(":"), f = c < 0 ? line : rawStrSlice(line, 0, c);
      let v = c < 0 ? "" : rawStrSlice(line, c + 1);
      if (v[0] === " ") v = rawStrSlice(v, 1);
      if (f === "data") this._data.push(v); else if (f === "event") this._type = v;
      else if (f === "id" && !rawStrIncludes(v, "\0")) this._nextId = v;
      else if (f === "retry" && reTest(/^\d+$/, v)) this._retry = Number(v);
    }
    _dispatch() {
      const data = this._data, type = this._type || "message";
      this._data = []; this._type = ""; this._lastId = this._nextId;
      if (data.length > 0) fire(this, new MessageEvent(type, { data: data.join("\n"), lastEventId: this._lastId, origin: new RealURL(this.url).origin }));
    }
    _reconnect() {
      if (this._conn !== null) { conns.delete(this._conn); this._conn = null; }
      if (this.readyState === 2) return;
      this.readyState = 0; fire(this, new Event("error"));
      if (this.readyState !== 2) this._tm = W.setTimeout(() => { this._tm = null; this._connect(); }, this._retry);
    }
    _fail() { if (this._conn !== null) { conns.delete(this._conn); this._conn = null; } this.readyState = 2; fire(this, new Event("error")); }
    close() {
      this.readyState = 2; if (this._tm !== null) { W.clearTimeout(this._tm); this._tm = null; }
      if (this._conn !== null) { conns.delete(this._conn); out(this._conn, this._route.name, { kind: "reset", reason: "cancelled" }); this._conn = null; }
    }
  }
  for (const [k, v] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSED: 2 })) { define(TearEventSource, k, v); define(TearEventSource.prototype, k, v); }
  W.EventSource = TearEventSource;

  class TearWebSocket extends EventTarget {
    constructor(url, protocols) {
      if (arguments.length < 1) throw new TypeError("Failed to construct 'WebSocket': 1 argument required, but only 0 present.");
      super();
      let u;
      try { u = new RealURL(String(url), W.location.href); } catch { throw new DOMException("Failed to construct 'WebSocket': The URL '" + wellFormed(String(url)) + "' is invalid.", "SyntaxError"); }
      if (u.protocol === "http:") u.protocol = "ws:"; else if (u.protocol === "https:") u.protocol = "wss:";
      if (u.protocol !== "ws:" && u.protocol !== "wss:") throw new DOMException("Invalid WebSocket scheme", "SyntaxError");
      if (u.href.includes("#")) throw new DOMException("Failed to construct 'WebSocket': The URL contains a fragment identifier ('" + u.hash.slice(1) + "'). Fragment identifiers are not allowed in WebSocket URLs.", "SyntaxError");
      const list = protocols === undefined ? [] : protocols !== null && (typeof protocols === "object" || typeof protocols === "function") && protocols[Symbol.iterator] != null ? Array.from(protocols, String) : [String(protocols)];
      for (const p of list) {
        if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(p)) throw new DOMException("Failed to construct 'WebSocket': The subprotocol '" + wellFormed(p) + "' is invalid.", "SyntaxError");
      }
      if (new Set(list).size < list.length) throw new DOMException("Failed to construct 'WebSocket': A subprotocol is duplicated.", "SyntaxError");
      this.url = u.href; this.readyState = 0; this.protocol = ""; this.extensions = ""; this.bufferedAmount = 0; this._binary = "blob";
      this.onopen = null; this.onmessage = null; this.onerror = null; this.onclose = null; this._q = [];
      const route = routeOf(this.url);
      if (route === null) {
        escape("WebSocket", this.url); this.readyState = 3;
        queueMicrotask(() => { fire(this, new Event("error")); fire(this, new CloseEvent("close", { code: 1006, reason: "", wasClean: false })); });
        return;
      }
      this._to = route.name;
      this._conn = openConn(route.name, { kind: "ws-open", url: this.url, protocols: list }, { waiting: () => this.readyState === 0, deliver: (m) => this._deliver(m) });
    }
    get binaryType() { return this._binary; }
    set binaryType(v) { v = String(v); if (v === "blob" || v === "arraybuffer") this._binary = v; }
    _pump() { while (this._q.length && this._q[0].p !== null) out(this._conn, this._to, this._q.shift().p); }
    send(data) {
      if (arguments.length < 1) throw new TypeError("Failed to execute 'send' on 'WebSocket': 1 argument required, but only 0 present.");
      if (this.readyState === 0) throw new DOMException("WebSocket is still CONNECTING", "InvalidStateError");
      if (this.readyState !== 1) {
        // Never sent, and never leaves the buffer.
        this.bufferedAmount += isCrossBlob(data) ? data.size : isCrossArrayBuffer(data) || rawIsView(data) ? data.byteLength : enc.encode(String(data)).length;
        return;
      }
      if (isCrossBlob(data)) {
        const it = { p: null }; this._q.push(it);
        track(data.arrayBuffer()).then((b) => { it.p = { kind: "ws-message", body: { bytes: b64Of(b) } }; this._pump(); });
        return;
      }
      const body = isCrossArrayBuffer(data) || rawIsView(data) ? { bytes: b64Of(data) } : { text: wellFormed(String(data)) };
      this._q.push({ p: { kind: "ws-message", body } }); this._pump();
    }
    close(code, reason) {
      // A reason needs a code, and a code is cut to an integer first.
      if (code !== undefined || reason !== undefined) {
        const n = Math.trunc(Number(code));
        if (n !== 1000 && !(n >= 3000 && n <= 4999)) throw new DOMException("Invalid close code", "InvalidAccessError");
        code = n;
      }
      reason = reason === undefined ? "" : wellFormed(String(reason));
      if (enc.encode(reason).length > 123) throw new DOMException("Close reason too long", "SyntaxError");
      if (this.readyState >= 2) return;
      if (this.readyState === 0) { this.readyState = 2; conns.delete(this._conn); out(this._conn, this._to, { kind: "reset", reason: "aborted" }); queueMicrotask(() => { this.readyState = 3; fire(this, new Event("error")); fire(this, new CloseEvent("close", { code: 1006, reason: "", wasClean: false })); }); return; }
      this.readyState = 2; this._q.push({ p: { kind: "ws-close", code: code === undefined ? 1005 : code, reason } }); this._pump();
    }
    _deliver(m) {
      if (this.readyState === 3) return;
      if (m.kind === "ws-accept" && this.readyState === 0) { this.readyState = 1; this.protocol = m.protocol || ""; fire(this, new Event("open")); }
      else if (m.kind === "ws-message" && this.readyState === 1) {
        const d = "text" in m.body ? m.body.text : (this.binaryType === "arraybuffer" ? bytesOf(m.body).buffer : new RealBlob([bytesOf(m.body)]));
        fire(this, new MessageEvent("message", { data: d, origin: new RealURL(this.url).origin }));
      } else if (m.kind === "ws-ping") {
        if (this.readyState === 1) out(this._conn, this._to, { kind: "ws-pong", ...(m.body === undefined ? {} : { body: m.body }) });
      } else if (m.kind === "ws-pong") {
        // Pongs only answer pings; the browser API exposes no event for them.
      } else if (m.kind === "ws-close") {
        const init = this.readyState === 2; this.readyState = 3; this._q = []; conns.delete(this._conn);
        if (!init) out(this._conn, this._to, { kind: "ws-close", code: m.code, reason: m.reason });
        fire(this, new CloseEvent("close", { code: m.code, reason: m.reason, wasClean: true }));
      } else if (m.kind === "reset" || (m.kind === "response" && this.readyState === 0)) {
        // A response instead of the handshake's 101 refuses it; nothing reads its body, so a streamed one is cut.
        if (m.stream) out(this._conn, this._to, { kind: "reset", reason: "refused" });
        this.readyState = 3; this._q = []; conns.delete(this._conn);
        fire(this, new Event("error")); fire(this, new CloseEvent("close", { code: 1006, reason: "", wasClean: false }));
      }
    }
  }
  for (const [k, v] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })) { define(TearWebSocket, k, v); define(TearWebSocket.prototype, k, v); }
  W.WebSocket = TearWebSocket;

  // -----------------------------------------------------------------------------------------------
  // Gate 4 (Deterministic Virtualization): hidden-iframe DetWorker & DetSharedWorker (__tearIsDetWorker).
  if (!isDetWorker) W.__tearWorkers = W.__tearWorkers || new Set();
  W.__tearChildWorkers = W.__tearChildWorkers || new Set();
  let workerSeq = 1, modBootSeq = 1;
  topRoot.__tearBootChain = topRoot.__tearBootChain || Promise.resolve();
  const sharedWorkers = (topRoot.__tearSharedWorkers = topRoot.__tearSharedWorkers || new Map());
  function parseWorkerOpts(opts, allowString, ctorName) {
    if (opts == null) return { type: "classic", name: "" };
    if (allowString && typeof opts === "string") return { type: "classic", name: opts };
    if (typeof opts !== "object") throw new TypeError("Failed to construct '" + ctorName + "': options must be an object.");
    const type = opts.type === undefined ? "classic" : String(opts.type);
    if (type !== "classic" && type !== "module") {
      throw new TypeError("Failed to construct '" + ctorName + "': The provided value '" + type + "' is not a valid enum value of type WorkerType.");
    }
    const name = opts.name === undefined ? "" : String(opts.name);
    return { type, name };
  }
  function workerBaseUrl() {
    const b = W.__tearWorkerBaseUrl || W.location.href;
    if (b && !b.startsWith("about:") && !b.startsWith("blob:") && !b.startsWith("data:")) return b;
    try {
      if (topWin && topWin.location && topWin.location.href && !topWin.location.href.startsWith("about:")) return topWin.location.href;
    } catch {}
    return cfg.appOrigin + "/";
  }
  function resolveWorkerInputUrl(u, baseUrl) {
    if (typeof u === "string") return new RealURL(u, baseUrl).href;
    if (u instanceof RealURL) return u.href;
    return u;
  }
  function installWorkerNetwork(w, netBaseUrl) {
    const ParentReq = w.Request;
    if (ParentReq) {
      w.Request = new Proxy(ParentReq, {
        construct(t, args, nt) {
          const a = args.slice();
          if (a.length > 0 && (typeof a[0] === "string" || a[0] instanceof RealURL || a[0] instanceof w.URL)) {
            a[0] = resolveWorkerInputUrl(String(a[0]), netBaseUrl);
          }
          return Reflect.construct(t, a, nt);
        },
      });
    }
    const parentFetch = W.fetch;
    const workerFetch = w.fetch;
    w.fetch = function fetch(input, init) {
      let resolvedInput = input;
      let targetUrl = null;
      if (typeof input === "string" || input instanceof RealURL || input instanceof w.URL) {
        try {
          targetUrl = resolveWorkerInputUrl(String(input), netBaseUrl);
          resolvedInput = targetUrl;
        } catch (e) {
          return w.Promise.reject(e);
        }
      } else if (isCrossRequest(input)) {
        targetUrl = input.url;
      }
      if (targetUrl !== null && typeof workerFetch === "function" && routeOf(targetUrl) === null && isLocal(targetUrl)) {
        return workerFetch(resolvedInput, init);
      }
      return parentFetch(resolvedInput, init);
    };
    const ParentXHR = W.XMLHttpRequest;
    w.XMLHttpRequest = class WorkerXHR extends ParentXHR {
      open(method, url, ...rest) {
        return super.open(method, resolveWorkerInputUrl(String(url), netBaseUrl), ...rest);
      }
    };
    const ParentWS = W.WebSocket;
    w.WebSocket = new Proxy(ParentWS, {
      construct(t, args, nt) {
        const a = args.slice();
        if (a.length > 0) a[0] = resolveWorkerInputUrl(String(a[0]), netBaseUrl);
        return Reflect.construct(t, a, nt);
      },
    });
    const ParentES = W.EventSource;
    w.EventSource = new Proxy(ParentES, {
      construct(t, args, nt) {
        const a = args.slice();
        if (a.length > 0) a[0] = resolveWorkerInputUrl(String(a[0]), netBaseUrl);
        return Reflect.construct(t, a, nt);
      },
    });
  }
  function spawnWorkerRealm(scriptUrl, seedVal, type, name, ctorName, beforeExec, hostDoc) {
    const base = workerBaseUrl();
    const absUrl = new RealURL(String(scriptUrl), base).href;
    const pin = pinBlobUrl(absUrl);
    const fetchUrl = pin ? pin.real : resolveBlobUrl(absUrl);
    // Serialize worker boots globally on topRoot.__tearBootChain so concurrent module fetches
    // never race Chromium's NetworkService, while yielding the chain immediately if a module's
    // top-level await suspends on a peer switch openConn(), timer, or Atomics.waitAsync.
    let releaseChain = null;
    const chainSlot = new Promise((r) => { releaseChain = r; });
    const prevChain = topRoot.__tearBootChain;
    topRoot.__tearBootChain = chainSlot;
    const yieldChain = () => {
      if (topRoot.__tearActiveYieldBoot === yieldChain) topRoot.__tearActiveYieldBoot = null;
      if (releaseChain) { const fn = releaseChain; releaseChain = null; fn(); }
    };
    return prevChain.then(async () => {
      try {
        if (!isLocal(absUrl)) {
          escape(ctorName, absUrl);
          throw new DOMException("Blocked cross-origin " + ctorName + " script: " + absUrl, "SecurityError");
        }
        let code = null;
        if (type === "classic") {
          const resp = await rawFetch(fetchUrl);
          if (!resp.ok) throw new Error("Failed to load worker script " + absUrl + " (HTTP " + resp.status + ")");
          code = await resp.text();
        }
        const targetDoc = hostDoc || document;
        const iframe = targetDoc.createElement("iframe");
        iframe.dataset.tearWorker = "1"; iframe.style.display = "none";
        topRoot.__tearSpawningWorker = true;
        try {
          (targetDoc.documentElement || targetDoc.body).appendChild(iframe);
        } finally {
          topRoot.__tearSpawningWorker = false;
        }
        const w = iframe.contentWindow;
        w.__tearIsDetWorker = true;
        w.__tearWorkerBaseUrl = absUrl;
        w.__tearWorkerType = type;
        w.__tearChildWorkers = w.__tearChildWorkers || new Set();
        define(w, "name", name);
        if (typeof w.__tearSetWorkerSeed === "function") w.__tearSetWorkerSeed(seedVal);
        else if (w.__tearCryptoApi) w.__tearCryptoApi.reseed(seedVal);
        else w.eval("(" + String(installCryptoSeed) + ")(" + seedVal + ");");
        const netBase = absUrl.startsWith("http://") || absUrl.startsWith("https://") ? absUrl : base;
        installWorkerNetwork(w, netBase);
        define(w, "importScripts", function importScripts(...urls) {
          if (type === "module") {
            throw new w.TypeError("Failed to execute 'importScripts' on 'WorkerGlobalScope': Module scripts don't support importScripts().");
          }
          for (const rawU of urls) {
            const u = new RealURL(String(rawU), netBase).href;
            if (!isLocal(u)) {
              escape("importScripts", u);
              throw new w.DOMException("Failed to execute 'importScripts' on 'WorkerGlobalScope': The script at '" + u + "' failed to load.", "NetworkError");
            }
            const x = new RealXHR();
            try {
              x.open("GET", resolveBlobUrl(u), false);
              x.send(null);
            } catch {
              throw new w.DOMException("Failed to execute 'importScripts' on 'WorkerGlobalScope': The script at '" + u + "' failed to load.", "NetworkError");
            }
            const okStatus = (x.status >= 200 && x.status < 300) || (x.status === 0 && (u.startsWith("blob:") || u.startsWith("data:")));
            if (!okStatus) {
              throw new w.DOMException("Failed to execute 'importScripts' on 'WorkerGlobalScope': The script at '" + u + "' failed to load (HTTP " + x.status + ").", "NetworkError");
            }
            w.eval(x.responseText + "\n//# sourceURL=" + u);
          }
        });
        if (w.__tear && topWin.__tearWorkers) topWin.__tearWorkers.add(w.__tear);
        const realm = { iframe, w, code, absUrl, type, name, _finishBoot: null, _closed: false };
        const proceed = beforeExec(realm);
        if (proceed === false) return realm;
        const reportEvalError = (e) => {
          const ev = new w.ErrorEvent("error", { error: e, message: String(e && e.message || e), filename: absUrl, cancelable: true });
          let handled = false;
          if (typeof w.onerror === "function") {
            try { if (w.onerror.call(w, ev.message, absUrl, 0, 0, e) === true) handled = true; } catch {}
          }
          w.__tearHandlingSyncError = true;
          try { w.dispatchEvent(ev); } finally { w.__tearHandlingSyncError = false; }
          if (ev.defaultPrevented) handled = true;
          if (!handled && typeof w.__tearWorkerErrorHandler === "function") w.__tearWorkerErrorHandler(e, e && e.message, absUrl, 0, 0);
        };
        if (type === "classic") {
          try {
            w.eval(code + "\n//# sourceURL=" + absUrl);
          } catch (e) {
            reportEvalError(e);
          }
        } else {
          topRoot.__tearActiveYieldBoot = yieldChain;
          const bootKey = "__tearModBoot_" + (modBootSeq++);
          const modErr = await new Promise((resolve) => {
            let settled = false;
            const finish = (err) => {
              if (settled) return;
              settled = true;
              realm._finishBoot = null;
              try { delete w[bootKey]; } catch {}
              resolve(err || null);
            };
            realm._finishBoot = () => { yieldChain(); finish(null); };
            w[bootKey] = {
              url: fetchUrl,
              ok: () => finish(null),
              err: (e) => finish(e || new Error("Failed to load module worker script " + absUrl)),
            };
            const doc = w.document;
            const sc = doc.createElement("script");
            sc.type = "module";
            sc.textContent = "const __b = window[" + JSON.stringify(bootKey) + "]; if (__b) import(__b.url).then(() => __b.ok(), (e) => __b.err(e));";
            sc.addEventListener("error", () => finish(new Error("Failed to load module worker script " + absUrl)), { once: true });
            (doc.head || doc.documentElement || doc.body).appendChild(sc);
          });
          if (modErr) reportEvalError(modErr);
        }
        return realm;
      } finally {
        yieldChain();
        if (pin) pin.release();
      }
    });
  }
  const dispatchWorkerError = (worker, err, message, filename, lineno, colno) => {
    const msg = message || (err && typeof err === "object" && "message" in err ? String(err.message) : String(err));
    const ev = new ErrorEvent("error", {
      error: err,
      message: msg,
      filename: filename || "",
      lineno: lineno || 0,
      colno: colno || 0,
      cancelable: true,
    });
    let handled = false;
    if (typeof worker.onerror === "function") {
      try { if (worker.onerror.call(worker, ev) === true) handled = true; } catch (e2) { failure(e2); }
    }
    worker.dispatchEvent(ev);
    if (ev.defaultPrevented) handled = true;
    if (!handled) failure(err != null ? err : msg);
  };
  // Gate 3/4 (Blink PrioritizeCompositingAfterInput 50ms kPostedMessage deferral & Mojo IPC jitter):
  // keep real MessageChannel / MessagePort instances while routing in-page deliveries through a
  // topRoot-owned FIFO queue (defined in topRoot's own realm so detached child iframes never wedge it),
  // scheduled via scheduler.postTask (user-blocking, 0ms, immune to 4ms DOMTimer clamp up to burst=64)
  // and drained deterministically in settled()/deliver() on Linux, macOS (cfg.macMode), and Windows.
  const bumpSelf = () => { activity += 1; };
  W.__tearBump = bumpSelf;
  const dispatchOnWin = (enqNs, port, ev) => {
    const prevPin = cbPinNs;
    if (cbPinNs === null && pinnedNs === null) cbPinNs = enqNs;
    try {
      port.dispatchEvent(ev);
    } finally {
      captureNewAnims(Number(curNs() - T0_NS) / 1e6);
      cbPinNs = prevPin;
    }
  };
  W.__tearMcDispatch = dispatchOnWin;
  const ownMc = {
    state: new WeakMap(),
    neutered: new WeakSet(),
    realms: new WeakMap(),
    q: [],
    scheduled: false,
    burst: 0,
    runTick: null,
    enqueue: null,
  };
  const scheduleOwnMc = () => {
    if (ownMc.scheduled) return;
    ownMc.scheduled = true;
    if (++ownMc.burst <= 64 && origSchedulerPostTask) {
      origSchedulerPostTask(ownMc.runTick, { priority: "user-blocking" }).catch(() => {});
    } else {
      rawSetTimeout(ownMc.runTick, ownMc.burst > 64 ? 4 : 0);
    }
  };
  ownMc.runTick = () => {
    ownMc.scheduled = false;
    const item = ownMc.q.shift();
    if (item) {
      try { item.fn(); } catch (e) { (item.fail || failure)(e); }
    }
    if (ownMc.q.length > 0) scheduleOwnMc();
    else ownMc.burst = 0;
  };
  ownMc.enqueue = (fn, fail) => {
    ownMc.q.push({ fn, fail });
    scheduleOwnMc();
  };
  if (topRoot === W && !topRoot.__tearMC) topRoot.__tearMC = ownMc;
  const getMc = () => {
    try {
      if (topRoot && !topRoot.closed && topRoot.__tearMC) return topRoot.__tearMC;
    } catch {}
    return ownMc;
  };
  {
    const initMc = getMc();
    initMc.realms.set(W.Array.prototype, W);
    initMc.realms.set(W.Object.prototype, W);
  }

  const MPProto = W.MessagePort && W.MessagePort.prototype;
  const origPost = MPProto && MPProto.postMessage;
  const origStart = MPProto && MPProto.start;
  const origClose = MPProto && MPProto.close;
  const origOnMsg = MPProto && Object.getOwnPropertyDescriptor(MPProto, "onmessage");
  const isMessagePort = (x) => {
    if (!x || typeof x !== "object" || !origOnMsg || !origOnMsg.get) return false;
    try { origOnMsg.get.call(x); return true; } catch { return false; }
  };
  const extractTransfer = (opt, apiName) => {
    if (opt === undefined || opt === null) return undefined;
    if (typeof opt !== "object") {
      throw new TypeError("Failed to execute 'postMessage' on '" + apiName + "': The provided value is not of type '(sequence<object> or StructuredSerializeOptions)'.");
    }
    if (Array.isArray(opt)) return opt;
    if (typeof opt[Symbol.iterator] === "function") return Array.from(opt);
    if (!("transfer" in opt) || opt.transfer === undefined) return undefined;
    const t = opt.transfer;
    if (t === null || typeof t !== "object" || typeof t[Symbol.iterator] !== "function") {
      throw new TypeError("Failed to execute 'postMessage' on '" + apiName + "': Failed to read the 'transfer' property from 'StructuredSerializeOptions': The object must have a callable @@iterator property.");
    }
    return Array.from(t);
  };
  const bindPortEnd = (end, newPort, recvWin, recvBump) => {
    const mc = getMc();
    end.port = newPort;
    end.started = false;
    end.win = recvWin;
    end.doc = recvWin.document;
    end.bump = recvBump || recvWin.__tearBump || bumpSelf;
    end.fail = recvWin.__tearFail || failure;
    end.dispatch = recvWin.__tearMcDispatch || dispatchOnWin;
    mc.state.set(newPort, end);
  };
  const cloneForTransfer = (targetWin, targetBump, value, transfer, sourcePort) => {
    const mc = getMc();
    if (sourcePort && transfer && transfer.length > 0) {
      const idx = transfer.indexOf(sourcePort);
      if (idx !== -1) {
        throw new DOMException("Port at index " + idx + " contains the source port.", "DataCloneError");
      }
    }
    const ports = transfer && transfer.length > 0 ? transfer.filter(isMessagePort) : [];
    const recvWin = targetWin || W;
    const cloneFn = (recvWin && !recvWin.closed && recvWin.__tearOrigStructuredClone) || origStructuredClone || W.structuredClone.bind(W);
    if (ports.length > 0) {
      const cloned = cloneFn({ data: value, ports }, { transfer });
      for (let i = 0; i < ports.length; i++) {
        const oldPort = ports[i];
        const newPort = cloned.ports[i];
        const end = mc.state.get(oldPort);
        mc.state.delete(oldPort);
        mc.neutered.add(oldPort);
        if (end) bindPortEnd(end, newPort, recvWin, targetBump);
      }
      return { data: cloned.data, ports: cloned.ports };
    }
    if ((!transfer || transfer.length === 0) && (value === null || value === undefined || typeof value === "boolean" || typeof value === "number" || typeof value === "string")) {
      return { data: value, ports: [] };
    }
    const data = transfer && transfer.length > 0 ? cloneFn(value, { transfer }) : cloneFn(value);
    return { data, ports: [] };
  };
  const deliverMc = (peerEnd, data, ports) => {
    const enqNs = curNs();
    const portList = ports || [];
    const mc = getMc();
    const entry = { task: null, data, ports: portList };
    const task = () => {
      if (peerEnd.closed || peerEnd.win.closed || (peerEnd.doc && peerEnd.win.document !== peerEnd.doc)) return;
      if (!peerEnd.started) {
        peerEnd.queue.push(entry);
        return;
      }
      peerEnd.bump();
      const ev = new peerEnd.win.MessageEvent("message", { data, ports: portList });
      peerEnd.dispatch(enqNs, peerEnd.port, ev);
    };
    entry.task = task;
    if (peerEnd.started) mc.enqueue(task, peerEnd.fail);
    else peerEnd.queue.push(entry);
  };
  const startMcPort = (port) => {
    const mc = getMc();
    const end = mc.state.get(port);
    if (!end || end.closed || end.started) return;
    end.started = true;
    while (end.queue.length > 0) {
      const entry = end.queue.shift();
      mc.enqueue(entry.task, end.fail);
    }
  };
  if (W.MessageChannel && MPProto) {
    const OrigMC = W.MessageChannel;
    W.MessageChannel = new Proxy(OrigMC, {
      construct(t, args, nt) {
        const ch = Reflect.construct(t, args, nt);
        const mc = getMc();
        const end1 = { port: ch.port1, peer: null, started: false, closed: false, native: false, queue: [], win: W, doc: W.document, bump: bumpSelf, fail: failure, dispatch: dispatchOnWin };
        const end2 = { port: ch.port2, peer: end1, started: false, closed: false, native: false, queue: [], win: W, doc: W.document, bump: bumpSelf, fail: failure, dispatch: dispatchOnWin };
        end1.peer = end2;
        mc.state.set(ch.port1, end1);
        mc.state.set(ch.port2, end2);
        return ch;
      },
    });
    define(MPProto, "postMessage", function postMessage(message) {
      if (arguments.length < 1) return origPost.call(this);
      const mc = getMc();
      if (mc.neutered.has(this)) return origPost.apply(this, arguments);
      const end = mc.state.get(this);
      if (!end || end.native || !end.peer || end.peer.native) return origPost.apply(this, arguments);
      const transfer = extractTransfer(arguments.length > 1 ? arguments[1] : undefined, "MessagePort");
      const pkt = cloneForTransfer(end.peer.win, end.peer.bump, message, transfer, this);
      activity += 1;
      if (end.closed || end.peer.closed) return;
      deliverMc(end.peer, pkt.data, pkt.ports);
    });
    define(MPProto, "start", function start() {
      startMcPort(this);
      return origStart.call(this);
    });
    define(MPProto, "close", function close() {
      const end = getMc().state.get(this);
      if (end) {
        end.closed = true;
        end.queue.length = 0;
      }
      return origClose.call(this);
    });
    if (origOnMsg && origOnMsg.get && origOnMsg.set) {
      Object.defineProperty(MPProto, "onmessage", {
        configurable: true,
        enumerable: true,
        get() { return origOnMsg.get.call(this); },
        set(fn) {
          const r = origOnMsg.set.call(this, fn);
          startMcPort(this);
          return r;
        },
      });
    }
  }
  if (origStructuredClone) {
    define(W, "structuredClone", function structuredClone(value, options) {
      if (arguments.length < 1) return origStructuredClone();
      if (options !== undefined && options !== null && typeof options === "object" && "transfer" in options && options.transfer !== undefined) {
        const t = options.transfer;
        if (t !== null && typeof t === "object" && typeof t[Symbol.iterator] === "function") {
          const arr = Array.from(t);
          if (arr.some(isMessagePort)) {
            return cloneForTransfer(W, bumpSelf, value, arr, null).data;
          }
        }
      }
      return arguments.length > 1 ? origStructuredClone(value, options) : origStructuredClone(value);
    });
  }
  if (origWinPostMessage) {
    const hasTear = (win) => { try { return Boolean(win && win.__tear && win.location); } catch { return false; } };
    define(W, "postMessage", function postMessage(message) {
      if (arguments.length < 1) return origWinPostMessage.apply(this, arguments);
      let targetOrigin = "/";
      let transfer;
      if (arguments.length >= 2 && typeof arguments[1] === "object" && arguments[1] !== null) {
        if ("targetOrigin" in arguments[1] && arguments[1].targetOrigin !== undefined) targetOrigin = String(arguments[1].targetOrigin);
        if ("transfer" in arguments[1] && arguments[1].transfer !== undefined && arguments[1].transfer !== null && typeof arguments[1].transfer[Symbol.iterator] === "function") {
          transfer = Array.from(arguments[1].transfer);
        }
      } else {
        if (arguments.length >= 2) targetOrigin = String(arguments[1]);
        if (arguments.length >= 3 && arguments[2] !== undefined && arguments[2] !== null && typeof arguments[2][Symbol.iterator] === "function") {
          transfer = Array.from(arguments[2]);
        }
      }
      const ports = transfer ? transfer.filter(isMessagePort) : [];
      if (ports.length === 0) return origWinPostMessage.apply(this, arguments);
      const mc = getMc();
      if (hasTear(this)) {
        const targetWin = this;
        let destOrigin = "";
        try { destOrigin = targetWin.location.origin; } catch {}
        const rawArg = arguments.length >= 2 && typeof arguments[1] === "object" && arguments[1] !== null ? arguments[1] : arguments[2];
        const sourceWin =
          (rawArg && typeof rawArg === "object" && mc.realms.get(Object.getPrototypeOf(rawArg))) ||
          targetWin.opener ||
          (targetWin.parent !== targetWin ? targetWin.parent : targetWin);
        let sourceOrigin = destOrigin;
        try { sourceOrigin = sourceWin.location.origin; } catch {}
        let parsedOrigin = targetOrigin;
        if (targetOrigin !== "*" && targetOrigin !== "/") {
          try { parsedOrigin = new RealURL(targetOrigin).origin; } catch {
            throw new DOMException("Failed to execute 'postMessage' on 'Window': Invalid target origin '" + targetOrigin + "' in a call to 'postMessage'.", "SyntaxError");
          }
        }
        const targetMatches =
          parsedOrigin === "*" ||
          (parsedOrigin === "/" ? sourceOrigin !== "null" && sourceOrigin === destOrigin : parsedOrigin !== "null" && parsedOrigin === destOrigin);
        const pkt = cloneForTransfer(targetWin, targetWin.__tearBump, message, transfer, null);
        if (!targetMatches) return;
        const targetDoc = targetWin.document;
        const enqNs = curNs();
        const targetBump = targetWin.__tearBump || bumpSelf;
        const targetFail = targetWin.__tearFail || failure;
        const targetDispatch = targetWin.__tearMcDispatch || dispatchOnWin;
        activity += 1;
        mc.enqueue(() => {
          if (targetWin.closed || (targetDoc && targetWin.document !== targetDoc)) return;
          targetBump();
          const ev = new targetWin.MessageEvent("message", {
            data: pkt.data,
            origin: sourceOrigin,
            source: sourceWin,
            ports: pkt.ports,
          });
          targetDispatch(enqNs, targetWin, ev);
        }, targetFail);
        return;
      }
      for (const p of ports) {
        const end = mc.state.get(p);
        if (end && !end.native) {
          if (end.peer && !end.peer.closed) {
            while (end.queue.length > 0) {
              const item = end.queue.shift();
              try { origPost.call(end.peer.port, item.data, item.ports); } catch {}
            }
          } else {
            end.queue.length = 0;
          }
          end.native = true;
          if (end.peer) end.peer.native = true;
        }
      }
      return origWinPostMessage.apply(this, arguments);
    });
  }

  class DetWorker extends EventTarget {
    constructor(scriptUrl, opts) {
      super();
      const { type, name } = parseWorkerOpts(opts, false, "Worker");
      this.onmessage = null; this.onmessageerror = null; this.onerror = null;
      this._term = false; this._closing = false; this._q = []; this._send = null; this._realm = null;
      W.__tearChildWorkers.add(this);
      const seq = workerSeq++;
      track(spawnWorkerRealm(scriptUrl, (seedBase + seq * 7919) >>> 0, type, name, "Worker", (r) => {
        if (this._term || this._closing) {
          if (r.w.__tear && topWin.__tearWorkers) topWin.__tearWorkers.delete(r.w.__tear);
          r.iframe.remove();
          return false;
        }
        this._realm = r;
        r.w.__tearWorkerErrorHandler = (err, msg, file, line, col) => {
          if (!this._term) dispatchWorkerError(this, err, msg, file || r.absUrl, line, col);
        };
        r.w.postMessage = (d, pOpts) => {
          if (this._term || this._closing) return;
          const transfer = extractTransfer(pOpts, "DedicatedWorkerGlobalScope");
          const pkt = cloneForTransfer(W, bumpSelf, d, transfer, null);
          queueMicrotask(() => { if (!this._term) { activity += 1; fire(this, new MessageEvent("message", { data: pkt.data, ports: pkt.ports })); } });
        };
        r.w.close = () => this._teardown(false);
        return true;
      }).then((r) => {
        if (this._term || this._closing) {
          if (this._realm) this._teardown(this._term);
          return;
        }
        this._send = (pkt) => {
          const mc = getMc();
          for (const p of pkt.ports) {
            const end = mc.state.get(p);
            if (end) bindPortEnd(end, p, r.w, r.w.__tearBump || bumpSelf);
          }
          queueMicrotask(() => {
            if (!this._term && !this._closing) {
              try { r.w.dispatchEvent(new r.w.MessageEvent("message", { data: pkt.data, ports: pkt.ports })); } catch (e) { r.w.__tearWorkerErrorHandler(e); }
            }
          });
        };
        for (const m of this._q) this._send(m);
        this._q = [];
      }, (e) => {
        W.__tearChildWorkers.delete(this);
        this._q = [];
        if (this._realm) {
          if (this._realm.w && this._realm.w.__tear && topWin.__tearWorkers) topWin.__tearWorkers.delete(this._realm.w.__tear);
          this._realm.iframe.remove();
          this._realm = null;
        }
        if (!this._term) dispatchWorkerError(this, e, e && e.message);
      }));
    }
    postMessage(d, opts) {
      activity += 1;
      const transfer = extractTransfer(opts, "Worker");
      const targetW = this._realm ? this._realm.w : W;
      const pkt = cloneForTransfer(targetW, targetW.__tearBump || bumpSelf, d, transfer, null);
      if (!this._term && !this._closing) {
        if (this._send) this._send(pkt);
        else this._q.push(pkt);
      }
    }
    _teardown(hard) {
      if (hard) this._term = true;
      this._closing = true;
      this._q = [];
      W.__tearChildWorkers.delete(this);
      if (this._realm) {
        const r = this._realm;
        this._realm = null;
        if (r._finishBoot) r._finishBoot();
        if (r.w && r.w.__tearChildWorkers) {
          for (const child of Array.from(r.w.__tearChildWorkers)) {
            try { child.terminate(); } catch {}
          }
          r.w.__tearChildWorkers.clear();
        }
        if (r.w && r.w.__tear && topWin.__tearWorkers) topWin.__tearWorkers.delete(r.w.__tear);
        r.iframe.remove();
      }
    }
    terminate() {
      this._teardown(true);
    }
  }
  class DetSharedWorker extends EventTarget {
    constructor(scriptUrl, opts) {
      super();
      const { type, name } = parseWorkerOpts(opts, true, "SharedWorker");
      this.onerror = null;
      const absUrl = new RealURL(String(scriptUrl), workerBaseUrl()).href;
      const originKey = (W.location && W.location.origin && W.location.origin !== "null") ? W.location.origin : cfg.appOrigin;
      const key = originKey + "\0" + absUrl + "::" + type + "::" + name;
      const ch = new MessageChannel(); this.port = ch.port1;
      let p = sharedWorkers.get(key);
      if (!p) {
        const seq = workerSeq++;
        p = track(spawnWorkerRealm(absUrl, (seedBase + 50000 + seq * 7919) >>> 0, type, name, "SharedWorker", (r) => {
          r.w.onconnect = null;
          r.w.__tearWorkerErrorHandler = (err, msg, file, line, col) => dispatchWorkerError(this, err, msg, file || absUrl, line, col);
          r.w.close = () => {
            r._closed = true;
            if (sharedWorkers.get(key) === p) sharedWorkers.delete(key);
            if (r._finishBoot) r._finishBoot();
            if (r.w && r.w.__tearChildWorkers) {
              for (const child of Array.from(r.w.__tearChildWorkers)) {
                try { child.terminate(); } catch {}
              }
              r.w.__tearChildWorkers.clear();
            }
            if (r.w && r.w.__tear && topWin.__tearWorkers) topWin.__tearWorkers.delete(r.w.__tear);
            r.iframe.remove();
          };
          return true;
        }, topWin.document));
        p.catch(() => { if (sharedWorkers.get(key) === p) sharedWorkers.delete(key); });
        sharedWorkers.set(key, p);
      }
      track(p.then((r) => {
        if (r._closed) return;
        const mc = getMc();
        const end = mc.state.get(ch.port2);
        if (end) bindPortEnd(end, ch.port2, r.w, r.w.__tearBump || bumpSelf);
        const ev = new r.w.MessageEvent("connect", { ports: [ch.port2] });
        if (typeof r.w.onconnect === "function") {
          try { r.w.onconnect(ev); } catch (e) { r.w.__tearWorkerErrorHandler(e); }
        }
        try { r.w.dispatchEvent(ev); } catch (e) { r.w.__tearWorkerErrorHandler(e); }
      }, (e) => { dispatchWorkerError(this, e, e && e.message); }));
    }
  }
  W.Worker = DetWorker; W.SharedWorker = DetSharedWorker;

  // Gate 3/4 (Blink cross-frame BroadcastChannel IPC races against window.postMessage):
  // virtualize BroadcastChannel onto a single topRoot-owned FIFO microtask registry so
  // BroadcastChannel and cross-frame postMessage deliver in exact deterministic order.
  const bcOrigin = (W.location && W.location.origin && W.location.origin !== "null")
    ? W.location.origin
    : (topWin.location && topWin.location.origin && topWin.location.origin !== "null" ? topWin.location.origin : cfg.appOrigin);
  const bcRegistry = (topRoot.__tearBC = topRoot.__tearBC || new Map());
  const msgQ = (topRoot.__tearMsgQ = topRoot.__tearMsgQ || { q: [], scheduled: false });
  const flushMsgQ = () => {
    msgQ.scheduled = false;
    while (msgQ.q.length > 0) {
      const fn = msgQ.q.shift();
      try { fn(); } catch (e) { failure(e); }
    }
  };
  const enqueueMsg = (fn) => {
    msgQ.q.push(fn);
    if (!msgQ.scheduled) { msgQ.scheduled = true; topRoot.queueMicrotask(flushMsgQ); }
  };
  const ownBCs = new Set();
  class DetBroadcastChannel extends EventTarget {
    constructor(name) {
      if (W.origin === "null" && topWin === W) {
        throw new DOMException("Can't create BroadcastChannel in an opaque origin", "SecurityError");
      }
      super();
      this.name = String(name);
      this.onmessage = null;
      this.onmessageerror = null;
      this._closed = false;
      this._win = W;
      this._key = bcOrigin + "\0" + this.name;
      this._fire = (ev) => { activity += 1; fire(this, ev); };
      let set = bcRegistry.get(this._key);
      if (!set) { set = new Set(); bcRegistry.set(this._key, set); }
      set.add(this);
      ownBCs.add(this);
    }
    postMessage(message) {
      if (this._closed) throw new DOMException("Channel is closed", "InvalidStateError");
      // Always structured-clone up front per spec (throws DataCloneError even with 0 receivers).
      const validated = structuredClone(message);
      activity += 1;
      const set = bcRegistry.get(this._key);
      if (!set) return;
      const targets = [];
      for (const rec of set) {
        if (rec !== this && !rec._closed && !rec._win.closed) targets.push(rec);
      }
      if (targets.length === 0) return;
      for (let i = 0; i < targets.length; i++) {
        const rec = targets[i];
        const cloned = i === 0 ? validated : structuredClone(message);
        enqueueMsg(() => {
          if (rec._closed || rec._win.closed) return;
          rec._fire(new rec._win.MessageEvent("message", { data: cloned, origin: bcOrigin }));
        });
      }
    }
    close() {
      if (this._closed) return;
      this._closed = true;
      ownBCs.delete(this);
      const set = bcRegistry.get(this._key);
      if (set) { set.delete(this); if (set.size === 0) bcRegistry.delete(this._key); }
    }
  }
  W.addEventListener("pagehide", () => {
    for (const ch of Array.from(ownBCs)) ch.close();
    for (const cw of Array.from(W.__tearChildWorkers)) { try { cw.terminate(); } catch {} }
    W.__tearChildWorkers.clear();
  });
  if ("BroadcastChannel" in W) W.BroadcastChannel = DetBroadcastChannel;



  // -----------------------------------------------------------------------------------------------
  // Gate 4 (Loud Refusal Guards): unvirtualizable hardware / UDP / side-channel / ServiceWorker / live AudioContext escapes.
  const blockCtor = (api, destFn) => function blocked(...args) {
    escape(api, destFn ? destFn(args) : api);
    throw new DOMException(api + " is blocked by tear (unhooked-traffic)", "SecurityError");
  };
  const blockTimeCtor = (api, destFn) => function blocked(...args) {
    escapeTime(api, destFn ? destFn(args) : api);
    throw new DOMException(api + " is blocked by tear (unhooked-time)", "NotSupportedError");
  };
  const rtcDest = (a) => { const s = a[0] && Array.isArray(a[0].iceServers) ? a[0].iceServers.flatMap((x) => [].concat(x && (x.urls || x.url) || [])).join(", ") : ""; return s || "peers over UDP"; };
  W.RTCPeerConnection = blockCtor("RTCPeerConnection", rtcDest);
  if ("webkitRTCPeerConnection" in W) W.webkitRTCPeerConnection = blockCtor("webkitRTCPeerConnection", rtcDest);
  if ("WebTransport" in W) W.WebTransport = blockCtor("WebTransport", (a) => String(a[0] || "webtransport"));
  if ("AudioContext" in W) W.AudioContext = blockTimeCtor("AudioContext", () => "live Web Audio clock");
  if ("webkitAudioContext" in W) W.webkitAudioContext = blockTimeCtor("webkitAudioContext", () => "live Web Audio clock");
  // Gate 3: V8's waitAsync timeout runs outside CDP virtual time. Keep V8's FIFO waiter list,
  // which Atomics.notify and Wasm's memory.atomic.notify both use, and time out via tear's timer:
  // postTask, because Blink clamps nested setTimeouts to 4 ms and doesn't clamp waitAsync.
  const nativeWaitAsync = W.Atomics.waitAsync, nativeNotify = W.Atomics.notify, atomicsLoad = W.Atomics.load;
  const postTask = W.scheduler.postTask;
  const typedArrayProto = Object.getPrototypeOf(W.Int32Array.prototype);
  const getWaitBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer").get;
  const getWaitOffset = Object.getOwnPropertyDescriptor(typedArrayProto, "byteOffset").get;
  const getWaitType = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
  const MAX_WAIT_TIMER_MS = 2147483647;
  const { waiters, sharedPrototypes } = (topRoot.__tearAtomics ??= { waiters: [], sharedPrototypes: new WeakSet() });
  // Chromium hides the SAB global outside cross-origin isolation, but Wasm can still allocate one.
  const sharedProto = W.SharedArrayBuffer?.prototype ??
    Object.getPrototypeOf(new W.WebAssembly.Memory({ initial: 0, maximum: 0, shared: true }).buffer);
  sharedPrototypes.add(sharedProto);
  const sharedSlice = sharedProto.slice;
  const { defineProperty, getOwnPropertyDescriptor, getPrototypeOf, isExtensible } = W.Object;
  const apply = W.Reflect.apply, species = W.Symbol.species;
  // The root can still clone during pagehide after a worker's iframe has been removed.
  const cloneWaitBuffer = W.crossOriginIsolated ? topRoot.__tearOrigStructuredClone : null;
  const sharesWaitMemory = (probe, buffer) => {
    const proto = getPrototypeOf(probe);
    // Without cloning, only Wasm can give us distinct wrappers. V8 freezes those wrappers
    // with their native prototype, so an app-defined constructor cannot mask the probe.
    if (!sharedPrototypes.has(proto) || getOwnPropertyDescriptor(probe, "constructor")) return false;
    const target = cloneWaitBuffer && isExtensible(probe) ? probe : proto;
    const saved = getOwnPropertyDescriptor(target, "constructor");
    defineProperty(target, "constructor", {
      configurable: saved?.configurable ?? true,
      value: { [species]: function () { return buffer; } },
    });
    try {
      // slice(0, 0) rejects a species result with the same shared data block. It reads and
      // writes no bytes, and its only callback here is the species constructor above.
      apply(sharedSlice, probe, [0, 0]);
      return false;
    } catch {
      return true; // Both buffers are SABs and the result needs zero bytes.
    } finally {
      if (saved) defineProperty(target, "constructor", saved);
      else delete target.constructor;
    }
  };
  const waitersOnCell = (waiter) => {
    const sameMemory = new Map([[waiter.buffer, true]]);
    let probe;
    return waiters.filter((w) => {
      if (w.at !== waiter.at) return false;
      if (!sameMemory.has(w.buffer)) {
        probe ??= cloneWaitBuffer ? cloneWaitBuffer(waiter.buffer) : waiter.buffer;
        sameMemory.set(w.buffer, sharesWaitMemory(probe, w.buffer));
      }
      return sameMemory.get(w.buffer);
    });
  };
  // V8 can't cancel an individual wait. Drain this cell and re-arm the survivors. A genuine
  // notify may already have dequeued the oldest entries, so match the number still waiting
  // to the newest entries and leave the older promises alone.
  const cancelWait = (waiter) => {
    let cell;
    try {
      cell = waitersOnCell(waiter);
    } catch {
      // A frozen SAB prototype can prevent the species check on a frozen Wasm wrapper.
      // Report the escape before notifying anything when we can't establish the queue identity.
      escapeTime("Atomics.waitAsync", "cannot identify the shared memory's native waiter queue");
      return false;
    }
    const waiting = [];
    for (let i = cell.length - 1; i >= 0; i--) {
      if (nativeNotify(waiter.cells, waiter.i, 1) !== 1) break;
      waiting.push(cell[i]);
    }
    for (let i = waiting.length - 1; i >= 0; i--) {
      if (waiting[i] !== waiter) waiting[i].arm();
    }
    return waiting.includes(waiter);
  };
  const dropOwnWaits = () => {
    for (const w of waiters.filter((x) => x.win === W)) {
      cancelWait(w);
      w.drop();
    }
  };
  W.addEventListener("pagehide", dropOwnWaits);
  define(W.Atomics, "waitAsync", function waitAsync(typedArray, index, value, timeout) {
    let i, ms;
    // V8 validates and coerces the arguments, in its own order.
    const result = nativeWaitAsync(typedArray, { valueOf() { return (i = +index); } }, value, {
      valueOf() { ms = +timeout; return ms <= 0 ? 0 : Infinity; },
    });
    if (!result.async) return result;
    i = Math.trunc(i) || 0;
    const native = result.value;
    const at = getWaitOffset.call(typedArray) + i * (getWaitType.call(typedArray) === "Int32Array" ? 4 : 8);
    result.value = new Promise((resolve) => {
      const timer = new AbortController();
      const watch = (p) => {
        waiter.native = p;
        p.then(() => {
          if (waiter.native === p) settle("ok");
        });
      };
      const waiter = {
        win: W, cells: typedArray, i, at, buffer: getWaitBuffer.call(typedArray), native: null,
        arm: () => watch(nativeWaitAsync(typedArray, i, atomicsLoad(typedArray, i)).value),
        drop: () => {
          waiter.native = null;
          waiters.splice(waiters.indexOf(waiter), 1);
          timer.abort();
          activity += 1;
        },
      };
      const settle = (outcome) => {
        waiter.drop();
        resolve(outcome);
      };
      waiters.push(waiter);
      watch(native);
      activity += 1;
      const schedule = (left) => {
        postTask(() => {
          if (left > MAX_WAIT_TIMER_MS) schedule(left - MAX_WAIT_TIMER_MS);
          else if (cancelWait(waiter)) settle("timed-out");
        }, { delay: Math.min(left, MAX_WAIT_TIMER_MS), signal: timer.signal }).catch(() => {}); // aborted by drop()
      };
      if (ms < Infinity) schedule(Math.ceil(ms));
      if (isDetWorker && typeof topRoot.__tearActiveYieldBoot === "function") topRoot.__tearActiveYieldBoot();
    });
    if (W.closed) dropOwnWaits(); // a worker still running after self.close()
    return result;
  });
  // Real workers can block and these can't. No browser lets a window block, so windows keep the native error.
  if (isDetWorker) {
    const refuseWait = blockTimeCtor("Atomics.wait", () => "worker script " + W.__tearWorkerBaseUrl);
    define(W.Atomics, "wait", function wait(typedArray, index, value, timeout) {
      let timeoutMs;
      // Let V8 validate the arguments and coerce the timeout before reading the cell.
      // A zero timeout makes waitAsync answer synchronously without queuing a waiter.
      const { value: result } = nativeWaitAsync(typedArray, index, value, {
        valueOf() { timeoutMs = +timeout; return 0; },
      });
      return result === "not-equal" || timeoutMs <= 0 ? result : refuseWait();
    });
  }
  if (W.navigator && "sendBeacon" in W.navigator) define(W.navigator, "sendBeacon", (u) => { escape("navigator.sendBeacon", String(u || "")); return false; });
  // WebGPU: real GPU work completes on real time outside the virtual clock, so it cannot run
  // here. But merely probing for it is read-only feature detection: by default the page sees a
  // GPU-less machine (`navigator.gpu` present, `requestAdapter()` resolves null) and takes its
  // CPU fallback, instead of failing the trial before any step runs.
  if (W.navigator) {
    const webgpu = cfg.webgpu || "gpu-less";
    if (webgpu === "refuse") {
      if ("gpu" in W.navigator) getter(W.navigator, "gpu", () => { escapeWebGpu(); throw new DOMException("the page used WebGPU (navigator.gpu), which webgpu: \"refuse\" refuses", "SecurityError"); });
    } else if (webgpu === "absent") {
      try { if (W.Navigator && W.Navigator.prototype) delete W.Navigator.prototype.gpu; } catch {}
      if ("gpu" in W.navigator) getter(W.navigator, "gpu", () => undefined);
    } else {
      define(W.navigator, "gpu", Object.freeze({
        requestAdapter: () => Promise.resolve(null),
        getPreferredCanvasFormat: () => "rgba8unorm",
        wgslLanguageFeatures: new Set(),
      }));
    }
  }
  try {
    if (W.navigator && W.navigator.serviceWorker && typeof W.navigator.serviceWorker.register === "function") {
      // "stub" (browser({ serviceWorkers: "stub" })): a best-effort registration the page catches
      // rejects plainly and records no escape. The default records the escape before rejecting,
      // so even a caught registration fails the trial. Define on the prototype too, so calling
      // ServiceWorkerContainer.prototype.register directly is not a bypass.
      const register = (u) => {
        if (cfg.serviceWorkers === "stub") {
          return Promise.reject(new DOMException("ServiceWorker is stubbed by tear (serviceWorkers: \"stub\")", "SecurityError"));
        }
        escape("serviceWorker", String(u || ""));
        return Promise.reject(new DOMException("ServiceWorker is blocked by tear (unhooked-traffic)", "SecurityError"));
      };
      // Prototype first: a throwing instance define must not skip it (the instance patch is
      // redundant once the prototype is patched).
      if (W.ServiceWorkerContainer && W.ServiceWorkerContainer.prototype) {
        define(W.ServiceWorkerContainer.prototype, "register", register);
      }
      define(W.navigator.serviceWorker, "register", register);
    }
  } catch {}
  try {
    if (W.navigator && W.navigator.mediaDevices) {
      const mdTarget = (W.MediaDevices && W.MediaDevices.prototype) || W.navigator.mediaDevices;
      if (typeof mdTarget.getUserMedia === "function") {
        define(mdTarget, "getUserMedia", () => {
          escapeTime("navigator.mediaDevices.getUserMedia", "live audio/video hardware capture");
          return Promise.reject(new DOMException("navigator.mediaDevices.getUserMedia is blocked by tear (unhooked-time)", "NotAllowedError"));
        });
      }
      if (typeof mdTarget.getDisplayMedia === "function") {
        define(mdTarget, "getDisplayMedia", () => {
          escapeTime("navigator.mediaDevices.getDisplayMedia", "live screen hardware capture");
          return Promise.reject(new DOMException("navigator.mediaDevices.getDisplayMedia is blocked by tear (unhooked-time)", "NotAllowedError"));
        });
      }
    }
  } catch {}
  if (W.Navigator && W.Navigator.prototype) {
    for (const legacyGum of ["getUserMedia", "webkitGetUserMedia"]) {
      if (legacyGum in W.Navigator.prototype) {
        define(W.Navigator.prototype, legacyGum, function blockedLegacyGum(_c, _ok, errCb) {
          escapeTime("navigator." + legacyGum, "live audio/video hardware capture");
          const err = new DOMException("navigator." + legacyGum + " is blocked by tear (unhooked-time)", "NotAllowedError");
          if (typeof errCb === "function") queueMicrotask(() => errCb(err));
        });
      }
    }
  }
  try {
    const geoTarget = (W.Geolocation && W.Geolocation.prototype) || (W.navigator && W.navigator.geolocation);
    if (geoTarget) {
      if (typeof geoTarget.getCurrentPosition === "function") {
        define(geoTarget, "getCurrentPosition", function blockedGetCurrentPosition(_ok, errCb) {
          escapeTime("navigator.geolocation.getCurrentPosition", "live geolocation hardware");
          const err = new DOMException("navigator.geolocation.getCurrentPosition is blocked by tear (unhooked-time)", "NotAllowedError");
          if (typeof errCb === "function") queueMicrotask(() => errCb(err));
        });
      }
      if (typeof geoTarget.watchPosition === "function") {
        define(geoTarget, "watchPosition", function blockedWatchPosition(_ok, errCb) {
          escapeTime("navigator.geolocation.watchPosition", "live geolocation hardware");
          const err = new DOMException("navigator.geolocation.watchPosition is blocked by tear (unhooked-time)", "NotAllowedError");
          if (typeof errCb === "function") queueMicrotask(() => errCb(err));
          return 0;
        });
      }
    }
  } catch {}

  // -----------------------------------------------------------------------------------------------
  // Host bridge: state inspection, switch message delivery, drift-gated timer flush, and nextTimerNs.
  function soonestTimerNs() {
    let min = null;
    for (const ms of pendingTimers.values()) if (min === null || ms < min) min = ms;
    for (const ms of pendingRafs.values()) if (min === null || ms < min) min = ms;
    if (W.__tearWorkers) {
      for (const wk of W.__tearWorkers) {
        const wn = wk.ownSoonestMs();
        if (wn !== null && (min === null || wn < min)) min = wn;
      }
    }
    return min === null ? null : (BigInt(min) * NS_PER_MS).toString();
  }
  function ownSoonestMs() {
    let min = null;
    for (const ms of pendingTimers.values()) if (min === null || ms < min) min = ms;
    return min;
  }
  function soonestPendingTimerMs() {
    let min = ownSoonestMs();
    if (W.__tearWorkers) {
      for (const wk of W.__tearWorkers) {
        const wn = wk.ownSoonestMs();
        if (wn !== null && (min === null || wn < min)) min = wn;
      }
    }
    return min;
  }
  function ownSoonestHeldMs() {
    let min = null;
    for (const h of heldTimers.values()) if (min === null || h.due < min) min = h.due;
    return min;
  }
  function soonestHeldMs() {
    let min = ownSoonestHeldMs();
    if (W.__tearWorkers) {
      for (const wk of W.__tearWorkers) {
        const wn = wk.ownSoonestHeldMs();
        if (wn !== null && (min === null || wn < min)) min = wn;
      }
    }
    return min;
  }
  function soonestRafMs() {
    let min = null;
    for (const ms of pendingRafs.values()) if (min === null || ms < min) min = ms;
    return min;
  }
  function totalPending() {
    let n = pendingWork + getMc().q.length;
    if (W.__tearWorkers) {
      for (const wt of W.__tearWorkers) {
        try { if (typeof wt.ownPending === "function") n += wt.ownPending(); } catch {}
      }
    }
    return n;
  }
  function totalActivity() {
    let n = activity;
    if (W.__tearWorkers) {
      for (const wk of W.__tearWorkers) {
        try { if (typeof wk.state === "function") n += wk.state(0).activity; } catch {}
      }
    }
    return n;
  }
  async function drainPending() {
    const mc = getMc();
    for (let i = 0; i < 128; i++) {
      for (let m = 0; m < 16; m++) await Promise.resolve();
      if (mc.q.length > 0) {
        const item = mc.q.shift();
        if (item) {
          try { item.fn(); } catch (e) { (item.fail || failure)(e); }
        }
        continue;
      }
      if (totalPending() > 0) continue;
      break;
    }
    if (mc.q.length === 0) {
      mc.scheduled = false;
      mc.burst = 0;
    }
  }
  W.__tear = {
    ownTimerOrder,
    state(from, fromTimer = 0, fromRaf = 0) {
      let waiting = 0, waitingTimers = 0, waitingRafs = 0;
      for (const [id, h] of conns) if (id >= from && h.waiting && h.waiting()) waiting += 1;
      for (const seq of pendingTimerSeqs.values()) if (seq >= fromTimer) waitingTimers += 1;
      for (const id of pendingRafs.keys()) if (id >= fromRaf) waitingRafs += 1;
      return { activity, sent, doc: DOC, nextConn: nextConnId, nextTimerSeq: timerSeq, nextRafSeq: macRafSeq, waiting, waitingTimers, waitingRafs };
    },
    hasObservers() { return hasObservers; },
    needsAnimFrame() {
      captureNewAnims(vNow());
      return animDirty || hasProgressAnims() || pendingViewTransitions > 0;
    },
    pendingViewTransitions() { return pendingViewTransitions; },
    ownSoonestAnimMs,
    ownPending() { return pendingWork; },
    async settled() {
      await drainPending();
      captureNewAnims(vNow());
      return {
        nextTimerNs: soonestTimerNs(),
        nextRafMs: soonestRafMs(),
        nextHeldMs: soonestHeldMs(),
        nextAnimMs: ownSoonestAnimMs(),
        nextPendingTimerMs: soonestPendingTimerMs(),
        needsAnimFrame: animDirty || hasProgressAnims() || pendingViewTransitions > 0,
        pendingViewTransitions,
        sent, doc: DOC, activity: totalActivity(), pending: totalPending(), hasObservers,
      };
    },
    sync(tNs) {
      const rawNow = Math.floor(OrigDateNow());
      if (tNs === null) {
        pinnedNs = null;
        unpinBaseRawMs = rawNow;
      } else {
        pinnedNs = BigInt(tNs);
        unpinBaseVirtualMs = Number(pinnedNs / NS_PER_MS);
        unpinBaseRawMs = rawNow;
      }
    },
    markClock() { markedRawMs = OrigDateNow(); },
    // Whether Blink's clock moved since the mark. False in a document that is loading or leaving:
    // it needs steps of its own to get there.
    clockMoved: () => OrigDateNow() > markedRawMs && documentSettled(),
    documentSettled,
    pinned() { return pinnedNs === null ? null : pinnedNs.toString(); },
    clockState() { return { pinned: pinnedNs === null ? null : pinnedNs.toString(), unpinBaseVirtualMs, unpinBaseRawMs }; },
    advanceUnpinFloor,
    curNs() { return curNs().toString(); },
    ceiling() { return { allowedMs, inAct }; },
    setCeiling(ms, act) {
      allowedMs = ms; inAct = Boolean(act);
      if (heldTimers.size > 0) timerOrder();
      if (W.__tearWorkers) for (const wk of W.__tearWorkers) wk.setCeiling(ms, act);
    },
    flushHeld,
    timerNavigationPending,
    cancelTimerNavigation,
    ownSoonestMs,
    ownSoonestHeldMs,
    async deliver(r) {
      const h = conns.get(r.conn);
      if (h) h.deliver(r.m);
      await drainPending();
      captureNewAnims(vNow());
      return {
        nextTimerNs: soonestTimerNs(),
        nextRafMs: soonestRafMs(),
        nextHeldMs: soonestHeldMs(),
        nextAnimMs: ownSoonestAnimMs(),
        nextPendingTimerMs: soonestPendingTimerMs(),
        needsAnimFrame: animDirty || hasProgressAnims() || pendingViewTransitions > 0,
        pendingViewTransitions,
        sent, doc: DOC, activity: totalActivity(), pending: totalPending(), hasObservers,
      };
    },
  };
})
