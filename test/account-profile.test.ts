/**
 * `getProfile()`: the signed-in account, as the Python SDK's `get_profile()`
 * reads it. One `GET /v1/users/profile` with the access token; the answer's
 * `data` object, or the answer itself when it has none; and the refusals every
 * authorized read has.
 *
 * The API here is a `fetch` handed to the client, so nothing leaves the process.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  ThalovantApiError,
  ThalovantApiUnreachableError,
  ThalovantAuthError,
  ThalovantControlPlane,
  type AccountProfile,
} from "../src/index.js";

const TOKEN = "synthetic-access-token";

const PROFILE = {
  id: "00000000-0000-4000-8000-000000000001",
  email: "zoe@example.invalid",
  display_name: "Zoé Bérubé",
  role: "user",
  a_later_member: { kept: true },
};

interface Call {
  url: string;
  method: string | undefined;
  authorization: string | null;
  body: unknown;
}

/** A control plane whose API gives `answer`, and the requests it was sent. */
function plane(answer: () => Response): { api: ThalovantControlPlane; calls: Call[] } {
  const calls: Call[] = [];
  const fetchStub: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method,
      authorization: new Headers(init?.headers).get("authorization"),
      body: init?.body,
    });
    return answer();
  };
  return { api: new ThalovantControlPlane("https://api.example.invalid", { accessToken: TOKEN, fetch: fetchStub }), calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("getProfile reads GET /v1/users/profile with the token and returns what is in data", async () => {
  const { api, calls } = plane(() => json({ data: PROFILE }));
  const profile: AccountProfile = await api.getProfile();
  assert.deepEqual(profile, PROFILE);
  assert.equal(profile.display_name, "Zoé Bérubé");
  assert.deepEqual(calls, [{
    url: "https://api.example.invalid/v1/users/profile",
    method: "GET",
    authorization: `Bearer ${TOKEN}`,
    body: undefined,
  }]);
});

test("an answer with no data object is returned as it came", async () => {
  for (const body of [PROFILE, { data: null }, { data: "text" }, { data: [PROFILE] }, {}]) {
    assert.deepEqual(await plane(() => json(body)).api.getProfile(), body);
  }
  // No body at all is an empty object, as for every other read.
  assert.deepEqual(await plane(() => new Response("")).api.getProfile(), {});
});

test("without an access token nothing is sent", async () => {
  const { api, calls } = plane(() => json({ data: PROFILE }));
  api.accessToken = undefined;
  await assert.rejects(api.getProfile(), (error: unknown) => {
    assert.ok(error instanceof ThalovantApiError);
    assert.match(error.message, /Missing Thalovant API access token/);
    return true;
  });
  assert.deepEqual(calls, []);
});

test("a refused token is ThalovantAuthError, and another refusal keeps its status", async () => {
  await assert.rejects(
    plane(() => json({ detail: "Could not validate credentials" }, 401)).api.getProfile(),
    (error: unknown) => {
      assert.ok(error instanceof ThalovantAuthError);
      assert.equal(error.statusCode, 401);
      assert.equal(error.detail, "Could not validate credentials");
      assert.ok(!error.message.includes(TOKEN));
      return true;
    },
  );
  await assert.rejects(plane(() => json({ detail: "Try later" }, 503)).api.getProfile(), (error: unknown) => {
    assert.ok(error instanceof ThalovantApiError && !(error instanceof ThalovantAuthError));
    assert.equal(error.statusCode, 503);
    return true;
  });
});

test("an answer that is not a JSON object, and an API out of reach, are the usual errors", async () => {
  for (const text of ["<html></html>", "[]", "null"]) {
    await assert.rejects(plane(() => new Response(text)).api.getProfile(), (error: unknown) => {
      assert.ok(error instanceof ThalovantApiError, text);
      assert.equal(error.statusCode, 200);
      return true;
    });
  }
  const { api } = plane(() => { throw new TypeError("fetch failed"); });
  await assert.rejects(api.getProfile(), ThalovantApiUnreachableError);
});
