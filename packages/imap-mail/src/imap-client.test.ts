import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { checkSearch, listInbox } from "./imap-client.js";

// A port that takes the TCP connection and hangs up at once, counting who knocked: enough to tell "the
// login was tried" from "it never left this machine", with no TLS or IMAP on the other end.
async function knockCounter(): Promise<{ server: Server; port: number; knocks: () => number }> {
  let knocks = 0;
  const server = createServer((socket) => {
    knocks += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("knock counter has no port");
  return { server, port: address.port, knocks: () => knocks };
}

async function withEnv(env: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(env);
  try {
    await run();
  } finally {
    apply(saved);
  }
}

const account = (port: number, password: string | undefined) => ({
  IMAP_MCP_HOST: "127.0.0.1",
  IMAP_MCP_PORT: String(port),
  IMAP_MCP_USER: "me@example.com",
  IMAP_MCP_PASSWORD: password,
  IMAP_MCP_LABEL: "Gmail",
});

// R45 and R51 (2026-12-03): the run had no GMAIL_APP_PASSWORD, the MCP client passed "${GMAIL_APP_PASSWORD}"
// through as the password, Gmail answered AUTHENTICATIONFAILED and the error said to check the app password.
for (const placeholder of ["${GMAIL_APP_PASSWORD}", "${env:GMAIL_APP_PASSWORD}"]) {
  test(`a password left as ${placeholder} names the unset variable and is never sent`, async () => {
    const { server, port, knocks } = await knockCounter();
    try {
      await withEnv(account(port, placeholder), async () => {
        await assert.rejects(listInbox(1, false), (err: Error) => {
          assert.match(err.message, /IMAP_MCP_PASSWORD/);
          assert.match(err.message, /GMAIL_APP_PASSWORD is not set/);
          assert.doesNotMatch(err.message, /current app password/);
          return true;
        });
      });
      assert.equal(knocks(), 0, "the placeholder reached the server as a password");
    } finally {
      server.close();
    }
  });
}

test("a placeholder with blanks or a line break around it still names the unset variable and is never sent", async () => {
  // How env files and hand-edited configs often carry it; the anchored check sent these to the server as the password.
  for (const placeholder of ["${GMAIL_APP_PASSWORD}\n", " ${GMAIL_APP_PASSWORD}", "${GMAIL_APP_PASSWORD} ", "\t${env:GMAIL_APP_PASSWORD}\r\n"]) {
    const { server, port, knocks } = await knockCounter();
    try {
      await withEnv(account(port, placeholder), async () => {
        await assert.rejects(listInbox(1, false), (err: Error) => {
          assert.match(err.message, /GMAIL_APP_PASSWORD is not set/, JSON.stringify(placeholder));
          return true;
        });
      });
      assert.equal(knocks(), 0, `${JSON.stringify(placeholder)} reached the server as a password`);
    } finally {
      server.close();
    }
  }
});

test("a real password still goes to the server", async () => {
  const { server, port, knocks } = await knockCounter();
  try {
    await withEnv(account(port, "abcdefghijklmnop"), async () => {
      await assert.rejects(listInbox(1, false), /Could not connect to Gmail/);
    });
    assert.equal(knocks(), 1);
  } finally {
    server.close();
  }
});

test("a password with ${x} inside it is a password, not a placeholder, and no part of it is printed", async () => {
  // Only a whole value of ${NAME} is a placeholder. Matched anywhere, this password was never sent and the error
  // named "dor_4x", a piece of it, as an unset variable.
  const { server, port, knocks } = await knockCounter();
  try {
    await withEnv(account(port, "Tr0ub${dor_4x}&3"), async () => {
      await assert.rejects(listInbox(1, false), (err: Error) => {
        assert.match(err.message, /Could not connect to Gmail/);
        for (const part of ["Tr0ub", "dor_4x", "&3", "${"]) assert.ok(!err.message.includes(part), `"${part}" in: ${err.message}`);
        return true;
      });
    });
    assert.equal(knocks(), 1, "the password never reached the server");
  } finally {
    server.close();
  }
});

test("a search with no answer at all is an error, not an empty mailbox", () => {
  // imapflow's search() returns undefined, not false, when no mailbox is selected any more (the connection closed after
  // the lock was taken). Passed on as a list, mark_read called every UID "not found" and listInbox threw a TypeError.
  for (const answer of [undefined, false] as const) {
    assert.throws(() => checkSearch(answer, "UID"), /The UID search failed/, String(answer));
  }
  assert.deepEqual(checkSearch([], "UID"), []);
  assert.deepEqual(checkSearch([1000, 1010], "UID"), [1000, 1010]);
});

test("a missing password is still reported as missing", async () => {
  await withEnv(account(1, undefined), async () => {
    await assert.rejects(listInbox(1, false), /Missing env var\(s\): IMAP_MCP_PASSWORD/);
  });
});
