/* ---------------------------------------------------------------------------
   Seating API. Runs in front of the static site; every path that isn't
   /api/* falls through to the built Astro pages untouched.

   Storage is a single Durable Object rather than a database, deliberately:
   a Durable Object is created by deploying this file, so there is nothing to
   set up in the Cloudflare dashboard and no database id to paste anywhere.
   It also runs one request at a time, which means two people tapping the same
   seat at the same instant is impossible by construction rather than by
   careful SQL.

   The gabbai password is set on first visit to /seats/admin/ and stored here
   as a salted hash — this repository is public, so it can't live in the code.
--------------------------------------------------------------------------- */

import { DurableObject } from "cloudflare:workers";
import { allSeats } from "../src/data/seating.js";
import { seudah as EVENT } from "../src/data/seudah.js";

const SEATS = new Map(allSeats.map((s) => [s.id, s]));

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

const clean = (v, max) =>
  typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "";

const hex = (buf) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hash(password, salt) {
  return hex(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${password}`))
  );
}

/* Never let a wrong guess be distinguishable by how long the check took. */
function sameString(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export class Seating extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS claims (
      id TEXT PRIMARY KEY, section TEXT NOT NULL, number INTEGER NOT NULL,
      name TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '',
      receipt TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
      claimed_at TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS receipts (
      receipt TEXT PRIMARY KEY, seats_allowed INTEGER NOT NULL DEFAULT 1,
      seats_used INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  }

  #rows(query, ...bind) {
    return this.ctx.storage.sql.exec(query, ...bind).toArray();
  }

  #setting(key) {
    return this.#rows("SELECT value FROM settings WHERE key = ?", key)[0]?.value ?? null;
  }

  /* ---- public ---- */

  list() {
    const seats = {};
    for (const row of this.#rows("SELECT id, name FROM claims")) {
      seats[row.id] = { status: "taken", name: row.name };
    }
    return { seats };
  }

  claim({ seatId, receipt, name, phone, wanted, section, number }) {
    const existing = this.#rows(
      "SELECT seats_allowed, seats_used FROM receipts WHERE receipt = ?",
      receipt
    )[0];

    if (!existing) {
      this.#rows(
        "INSERT INTO receipts (receipt, seats_allowed, seats_used, created_at) VALUES (?, ?, 0, datetime('now'))",
        receipt,
        wanted
      );
    } else if (wanted > existing.seats_allowed) {
      // Bought the pair but said "one seat" the first time round. The allowance
      // is raised so they can come back for the second, never lowered.
      this.#rows("UPDATE receipts SET seats_allowed = ? WHERE receipt = ?", wanted, receipt);
    }

    const ticket = this.#rows(
      "SELECT seats_allowed, seats_used FROM receipts WHERE receipt = ?",
      receipt
    )[0];

    if (ticket.seats_used >= ticket.seats_allowed) {
      return {
        error:
          "That confirmation number has already been used for every seat it covers. " +
          "If this is a mistake, message the gabbai.",
        status: 409,
      };
    }

    if (this.#rows("SELECT id FROM claims WHERE id = ?", seatId).length) {
      return { error: "Someone just took that seat. Please pick another.", status: 409 };
    }

    this.#rows(
      "INSERT INTO claims (id, section, number, name, phone, receipt, note, claimed_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, '', datetime('now'))",
      seatId,
      section,
      number,
      name,
      phone,
      receipt
    );
    this.#rows("UPDATE receipts SET seats_used = seats_used + 1 WHERE receipt = ?", receipt);

    return {
      seat: { id: seatId, section, number, name },
      remaining: ticket.seats_allowed - ticket.seats_used - 1,
    };
  }

  /* ---- gabbai ---- */

  needsSetup() {
    return { needsSetup: this.#setting("adminHash") === null };
  }

  async setPassword(password) {
    if (this.#setting("adminHash") !== null) {
      return { error: "A password has already been set for this chart.", status: 409 };
    }
    if (password.length < 6) {
      return { error: "Use at least 6 characters.", status: 400 };
    }
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    this.#rows("INSERT INTO settings (key, value) VALUES ('adminSalt', ?)", salt);
    this.#rows(
      "INSERT INTO settings (key, value) VALUES ('adminHash', ?)",
      await hash(password, salt)
    );
    return { ok: true };
  }

  async checkPassword(password) {
    // A password set in the Cloudflare dashboard wins, for anyone who'd rather
    // manage it there.
    if (this.env.ADMIN_TOKEN) return sameString(password, this.env.ADMIN_TOKEN);
    const stored = this.#setting("adminHash");
    const salt = this.#setting("adminSalt");
    if (!stored || !salt) return false;
    return sameString(await hash(password, salt), stored);
  }

  exportRows() {
    return {
      rows: this.#rows(
        "SELECT c.section, c.number, c.name, c.phone, c.receipt, " +
          "COALESCE(r.seats_allowed, 0) AS paid_for, c.note, c.claimed_at " +
          "FROM claims c LEFT JOIN receipts r ON r.receipt = c.receipt " +
          "ORDER BY c.section DESC, c.number ASC"
      ),
    };
  }

  adminSeat({ seatId, section, number, name, phone, note, clear }) {
    if (clear) {
      const row = this.#rows("SELECT receipt FROM claims WHERE id = ?", seatId)[0];
      this.#rows("DELETE FROM claims WHERE id = ?", seatId);
      // Freeing a seat hands back one seat of the allowance, so moving one half
      // of a pair payment doesn't burn the other.
      if (row?.receipt) {
        this.#rows(
          "UPDATE receipts SET seats_used = MAX(seats_used - 1, 0) WHERE receipt = ?",
          row.receipt
        );
        this.#rows("DELETE FROM receipts WHERE receipt = ? AND seats_used = 0", row.receipt);
      }
      return { ok: true };
    }

    if (this.#rows("SELECT id FROM claims WHERE id = ?", seatId).length) {
      this.#rows(
        "UPDATE claims SET name = ?, phone = ?, note = ? WHERE id = ?",
        name,
        phone,
        note,
        seatId
      );
    } else {
      this.#rows(
        "INSERT INTO claims (id, section, number, name, phone, receipt, note, claimed_at) " +
          "VALUES (?, ?, ?, ?, ?, '', ?, datetime('now'))",
        seatId,
        section,
        number,
        name,
        phone,
        note
      );
    }
    return { ok: true };
  }
}

/* ---------------------------------------------------------------------------
   The Rosh Hashanah seudah sign-up. A separate object from the seating chart,
   with the same property that matters: it handles one request at a time, so
   the 50-place cap cannot be overshot by two people submitting at once.
--------------------------------------------------------------------------- */
export class Seudah extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS signups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, seats INTEGER NOT NULL,
      contact TEXT NOT NULL DEFAULT '', code TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL)`);

    // The table shipped before cancel codes existed, so an already-deployed
    // object needs the column adding rather than creating.
    const columns = sql.exec("PRAGMA table_info(signups)").toArray();
    if (!columns.some((c) => c.name === "code")) {
      sql.exec("ALTER TABLE signups ADD COLUMN code TEXT NOT NULL DEFAULT ''");
    }
  }

  /* A short code, in an alphabet with no 0/O or 1/I, so it survives being
     read off a screen and typed on a phone. */
  #newCode() {
    const alphabet = "ACDEFGHJKLMNPQRTUVWXY3456789";
    for (let tries = 0; tries < 40; tries++) {
      const code = [...crypto.getRandomValues(new Uint8Array(6))]
        .map((n) => alphabet[n % alphabet.length])
        .join("");
      if (!this.#rows("SELECT id FROM signups WHERE code = ?", code).length) return code;
    }
    return null;
  }

  #rows(query, ...bind) {
    return this.ctx.storage.sql.exec(query, ...bind).toArray();
  }

  #reserved() {
    return this.#rows("SELECT COALESCE(SUM(seats), 0) AS n FROM signups")[0].n;
  }

  /* The public view. Contact details are deliberately not included — the guest
     list is shown to everyone, phone numbers are not. */
  state() {
    const reserved = this.#reserved();
    return {
      capacity: EVENT.capacity,
      reserved,
      remaining: Math.max(EVENT.capacity - reserved, 0),
      closed: reserved >= EVENT.capacity,
      guests: this.#rows(
        "SELECT id, name, seats FROM signups ORDER BY id ASC"
      ),
    };
  }

  signUp({ name, seats, contact }) {
    const reserved = this.#reserved();
    const remaining = EVENT.capacity - reserved;

    if (remaining <= 0) {
      return { error: "The seudah is full — all 50 places are taken.", status: 409 };
    }
    if (seats > remaining) {
      return {
        error:
          remaining === 1
            ? "Only 1 place is left, so that many won't fit. Try 1, or message the gabbai."
            : `Only ${remaining} places are left, so that many won't fit. Try ${remaining} or fewer.`,
        status: 409,
      };
    }

    const code = this.#newCode();
    if (!code) {
      return { error: "Couldn't save that — please try again.", status: 500 };
    }

    this.#rows(
      "INSERT INTO signups (name, seats, contact, code, created_at) " +
        "VALUES (?, ?, ?, ?, datetime('now'))",
      name,
      seats,
      contact,
      code
    );

    const id = this.#rows("SELECT id FROM signups WHERE code = ?", code)[0].id;
    return { ok: true, code, id, ...this.state() };
  }

  /* Cancelling your own place. The code is the proof it's yours — without it
     one tap from a stranger could take somebody else off the list. */
  cancel(code) {
    const row = this.#rows("SELECT id, name, seats FROM signups WHERE code = ?", code)[0];
    if (!row) {
      return {
        error: "That code doesn't match a reservation. Check it and try again.",
        status: 404,
      };
    }
    this.#rows("DELETE FROM signups WHERE code = ?", code);
    return { ok: true, cancelled: { name: row.name, seats: row.seats }, ...this.state() };
  }

  /* ---- run by whoever holds the site password ---- */

  listAll() {
    return {
      rows: this.#rows(
        "SELECT id, name, seats, contact, code, created_at FROM signups ORDER BY id ASC"
      ),
    };
  }

  remove(id) {
    this.#rows("DELETE FROM signups WHERE id = ?", id);
    return { ok: true, ...this.state() };
  }
}

/* ---------------------------------------------------------------------------
   Course sign-ups (Or HaYichud). A couple fills in the form on the site, is
   sent to the payment page, and the payment page sends them back to a
   "paid" page that marks their sign-up as paid. A job on the Rav's computer
   reads the list (with a token set on first use and stored here as a salted
   hash, because this repository is public) and sends the emails.
--------------------------------------------------------------------------- */
export class CourseSignups extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS signups (
      id TEXT PRIMARY KEY, course TEXT NOT NULL, created_at TEXT NOT NULL,
      paid_at TEXT NOT NULL DEFAULT '', data TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  }
  #rows(query, ...bind) {
    return this.ctx.storage.sql.exec(query, ...bind).toArray();
  }
  #setting(key) {
    return this.#rows("SELECT value FROM settings WHERE key = ?", key)[0]?.value ?? null;
  }
  add(course, data) {
    const count = this.#rows("SELECT COUNT(*) AS n FROM signups WHERE course = ?", course)[0].n;
    if (count > 3000) return { error: "Sign-up is closed. Please write to us.", status: 503 };
    const id = crypto.randomUUID();
    this.#rows(
      "INSERT INTO signups (id, course, created_at, data) VALUES (?, ?, ?, ?)",
      id, course, new Date().toISOString(), JSON.stringify(data)
    );
    return { ok: true, id };
  }
  paid(course, id) {
    const row = this.#rows("SELECT paid_at FROM signups WHERE id = ? AND course = ?", id, course)[0];
    if (!row) return { error: "Sign-up not found.", status: 404 };
    if (!row.paid_at)
      this.#rows("UPDATE signups SET paid_at = ? WHERE id = ?", new Date().toISOString(), id);
    return { ok: true };
  }
  // The key CardCom must show when it reports a payment. Set with the list token.
  async setHook(token, key) {
    const salt = this.#setting("salt");
    if (!salt || token.length < 24 || !sameString(await hash(token, salt), this.#setting("hash") ?? ""))
      return { error: "Not allowed.", status: 403 };
    if (key.length < 24) return { error: "Key too short.", status: 400 };
    this.#rows("INSERT OR REPLACE INTO settings (key, value) VALUES ('hookhash', ?)", await hash(key, salt));
    return { ok: true };
  }
  async hookOk(key) {
    const salt = this.#setting("salt"), want = this.#setting("hookhash");
    return !!salt && !!want && key.length >= 24 && sameString(await hash(key, salt), want);
  }
  async list(course, token) {
    if (token.length < 24) return { error: "Not allowed.", status: 403 };
    let salt = this.#setting("salt");
    if (!salt) {
      // First use: whoever holds the token now owns the list.
      salt = hex(crypto.getRandomValues(new Uint8Array(16)));
      this.#rows("INSERT INTO settings (key, value) VALUES ('salt', ?)", salt);
      this.#rows("INSERT INTO settings (key, value) VALUES ('hash', ?)", await hash(token, salt));
    } else if (!sameString(await hash(token, salt), this.#setting("hash") ?? "")) {
      return { error: "Not allowed.", status: 403 };
    }
    return {
      ok: true,
      signups: this.#rows(
        "SELECT id, created_at, paid_at, data FROM signups WHERE course = ? ORDER BY created_at", course
      ).map((r) => ({ id: r.id, created_at: r.created_at, paid_at: r.paid_at, ...JSON.parse(r.data) })),
    };
  }
}

const COURSES = new Set(["or-hayichud"]);
// Courses paid on a CardCom page with no sign-up form before it. Their thank-you
// page says "someone landed here", and CardCom itself can report the payment.
const PAY_COURSES = new Set(["orhaisha-zoom", "mens-course"]);

async function payRoute(request, env, url, course, action) {
  const store = env.COURSES.get(env.COURSES.idFromName("main"));
  if (action === "hook") {
    // CardCom calls this itself after a payment, with the details as fields.
    const fields = {};
    for (const [k, v] of url.searchParams) if (k !== "k") fields[clean(k, 40)] = clean(v, 200);
    if (request.method === "POST") {
      const type = request.headers.get("content-type") ?? "";
      const body = type.includes("json")
        ? await request.json().catch(() => ({}))
        : Object.fromEntries(await request.formData().catch(() => new FormData()));
      for (const [k, v] of Object.entries(body).slice(0, 60))
        if (typeof v !== "object") fields[clean(k, 40)] = clean(String(v), 200);
    }
    // No key is asked for: CardCom's page settings take a plain address. A report is a
    // notice to check in CardCom, not proof of payment; "keyed" says whether a key came with it.
    const keyed = await store.hookOk(clean(url.searchParams.get("k"), 200));
    await store.add(course, { source: "cardcom", keyed, fields });
    return new Response("OK");
  }
  if (request.method !== "POST") return json({ error: "Not found." }, 404);
  const body = await request.json().catch(() => ({}));
  if (action === "landed")
    return reply(await store.add(course, { source: "page", query: clean(body.query, 1500) }));
  if (action === "sethook") return reply(await store.setHook(clean(body.token, 200), clean(body.key, 200)));
  if (action === "list") return reply(await store.list(course, clean(body.token, 200)));
  return json({ error: "Not found." }, 404);
}

async function courseRoute(request, env, url) {
  const p = url.pathname.match(/^\/api\/course\/([a-z-]+)\/(landed|hook|sethook|list)$/);
  if (p && PAY_COURSES.has(p[1])) return payRoute(request, env, url, p[1], p[2]);
  const m = url.pathname.match(/^\/api\/course\/([a-z-]+)\/(signup|paid|list)$/);
  if (!m || !COURSES.has(m[1]) || request.method !== "POST")
    return json({ error: "Not found." }, 404);
  const body = await request.json().catch(() => ({}));
  const store = env.COURSES.get(env.COURSES.idFromName("main"));
  if (m[2] === "signup") {
    const d = {
      husband: clean(body.husband, 40), wife: clean(body.wife, 40), last: clean(body.last, 60),
      whatsapp: clean(body.whatsapp, 30), email: clean(body.email, 120).toLowerCase(),
      city: clean(body.city, 80), note: clean(body.note, 1000),
    };
    if (d.husband.length < 2 || d.wife.length < 2 || d.last.length < 2)
      return json({ error: "Please fill in both first names and your last name." }, 400);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.email))
      return json({ error: "Please enter a valid email address." }, 400);
    if (d.whatsapp.replace(/\D/g, "").length < 7)
      return json({ error: "Please enter a WhatsApp number." }, 400);
    return reply(await store.add(m[1], d));
  }
  if (m[2] === "paid") return reply(await store.paid(m[1], clean(body.id, 40)));
  return reply(await store.list(m[1], clean(body.token, 200)));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    try {
      if (url.pathname.startsWith("/api/course/")) return await courseRoute(request, env, url);
      // One chart and one seudah, so one object each. Everything is
      // serialised through them.
      const room = env.SEATING.get(env.SEATING.idFromName("main"));
      const meal = env.SEUDAH.get(env.SEUDAH.idFromName("main"));
      return await route(request, env, url, room, meal);
    } catch {
      return json({ error: "Server error. Try again in a moment." }, 500);
    }
  },
};

const reply = (result) =>
  result.error ? json({ error: result.error }, result.status ?? 400) : json(result);

async function route(request, env, url, room, meal) {
  const path = url.pathname;
  const body =
    request.method === "POST" ? await request.json().catch(() => ({})) : {};

  /* ---- public ---- */
  if (path === "/api/seats" && request.method === "GET") {
    return json(await room.list());
  }

  if (path === "/api/claim" && request.method === "POST") {
    const seatId = clean(body.seatId, 8);
    const seat = SEATS.get(seatId);
    const receipt = clean(body.receipt, 40).toUpperCase();
    const name = clean(body.name, 40);
    const phone = clean(body.phone, 24);

    if (!seat) return json({ error: "That seat doesn't exist." }, 400);
    if (receipt.length < 4)
      return json({ error: "Enter the confirmation number from your receipt." }, 400);
    if (name.length < 2) return json({ error: "Enter your name." }, 400);
    if (phone.length < 7) return json({ error: "Enter a phone number." }, 400);

    return reply(
      await room.claim({
        seatId,
        receipt,
        name,
        phone,
        wanted: body.seats === 2 ? 2 : 1,
        section: seat.section,
        number: seat.number,
      })
    );
  }

  /* ---- the seudah ---- */
  if (path === "/api/seudah" && request.method === "GET") {
    return json(await meal.state());
  }

  if (path === "/api/seudah/signup" && request.method === "POST") {
    const name = clean(body.name, 40);
    const contact = clean(body.contact, 60);
    const seats = Number(body.seats);

    if (name.length < 2) return json({ error: "Please enter your name." }, 400);
    if (!Number.isInteger(seats) || seats < 1) {
      return json({ error: "How many places do you need?" }, 400);
    }
    if (seats > EVENT.maxPerSignup) {
      return json(
        {
          error:
            `${EVENT.maxPerSignup} places is the most you can book at once. ` +
            "For a larger group, message the gabbai.",
        },
        400
      );
    }

    return reply(await meal.signUp({ name, seats, contact }));
  }

  if (path === "/api/seudah/cancel" && request.method === "POST") {
    const code = clean(body.code, 12).toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length < 4) return json({ error: "Enter your cancellation code." }, 400);
    return reply(await meal.cancel(code));
  }

  /* ---- gabbai ---- */
  if (path === "/api/admin/status" && request.method === "GET") {
    return json(await room.needsSetup());
  }

  if (path === "/api/admin/setup" && request.method === "POST") {
    return reply(await room.setPassword(clean(body.password, 80)));
  }

  if (path.startsWith("/api/admin/")) {
    const password = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!(await room.checkPassword(password))) return json({ error: "Wrong password." }, 401);

    if (path === "/api/admin/ping") return json({ ok: true });
    if (path === "/api/admin/export") return json(await room.exportRows());

    // The seudah list, and taking someone off it — a duplicate, or somebody
    // who cancels. Without this a wrong entry would hold places to the end.
    if (path === "/api/admin/seudah") return json(await meal.listAll());

    if (path === "/api/admin/seudah/remove" && request.method === "POST") {
      const id = Number(body.id);
      if (!Number.isInteger(id)) return json({ error: "Which entry?" }, 400);
      return json(await meal.remove(id));
    }

    if (path === "/api/admin/seat" && request.method === "POST") {
      const seatId = clean(body.seatId, 8);
      const seat = SEATS.get(seatId);
      if (!seat) return json({ error: "That seat doesn't exist." }, 400);

      const name = clean(body.name, 40);
      if (!body.clear && name.length < 2) return json({ error: "Enter a name." }, 400);

      return reply(
        await room.adminSeat({
          seatId,
          section: seat.section,
          number: seat.number,
          name,
          phone: clean(body.phone, 24),
          note: clean(body.note, 80),
          clear: Boolean(body.clear),
        })
      );
    }
  }

  return json({ error: "Not found." }, 404);
}
