// Tumli (tidligere Familielogistikk) – testversjon
// Express + Postgres. Innlogging med e-post og passord, én familie per konto,
// invitasjonslenker, felles avtaler og (valgfritt) bildelesing via Claude API.

// Feillogging til Sentry slås på med SENTRY_DSN (valgfritt). Må lastes før alt annet.
const SENTRY_DSN = process.env.SENTRY_DSN || "";
const VERSION = (process.env.RENDER_GIT_COMMIT || "lokal").slice(0, 7);
const APP_ENV = process.env.APP_ENV || (process.env.NODE_ENV === "production" ? "produksjon" : "lokal");
let Sentry = null;
if (SENTRY_DSN) {
  try { Sentry = require("@sentry/node"); Sentry.init({ dsn: SENTRY_DSN, environment: APP_ENV, release: VERSION, tracesSampleRate: 0, sendDefaultPii: false }); }
  catch (e) { console.error("Sentry kunne ikke starte:", e.message); Sentry = null; }
}
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const bcrypt = require("bcryptjs");
const { Pool } = require("pg");
const dns = require("dns").promises;
const net = require("net");
const ical = require("node-ical");

const PORT = process.env.PORT || 3000;
const PROD = process.env.NODE_ENV === "production";
const DATABASE_URL = process.env.DATABASE_URL;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY || "";
const SESSION_DAYS = 60;
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const MAIL_FROM = process.env.MAIL_FROM || "Tumli <noreply@tumli.app>";
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
const INVITE_DAYS = 7;

if (!DATABASE_URL) {
  console.error("DATABASE_URL mangler. Se README.md.");
  process.exit(1);
}

// SSL: Render's internal hostnames (no dots, e.g. dpg-xxxx-a) and localhost connect without SSL;
// external hostnames use SSL. Override with PGSSL=disable or PGSSL=require.
function sslFor(url) {
  if (process.env.PGSSL === "disable") return false;
  if (process.env.PGSSL === "require") return { rejectUnauthorized: false };
  const host = new URL(url).hostname;
  return host === "localhost" || host === "127.0.0.1" || !host.includes(".") ? false : { rejectUnauthorized: false };
}
// DB_SCHEMA lar testmiljøet dele database med produksjon uten å se de samme tabellene
const DB_SCHEMA = /^[a-z_][a-z0-9_]{0,40}$/.test(process.env.DB_SCHEMA || "") ? process.env.DB_SCHEMA : "";
const pool = new Pool({ connectionString: DATABASE_URL, ssl: sslFor(DATABASE_URL), max: 5, ...(DB_SCHEMA ? { options: `-c search_path=${DB_SCHEMA},public` } : {}) });

// En tilkobling som faller ut (f.eks. når databasen startes på nytt) skal ikke krasje appen
pool.on("error", (e) => console.error("Databasetilkobling feilet:", e.message));

// ---------- schema ----------
async function migrate() {
  if (DB_SCHEMA) await pool.query(`create schema if not exists ${DB_SCHEMA}`);
  await pool.query(`
    create table if not exists families (
      id uuid primary key default gen_random_uuid(),
      name text not null,
      members jsonb not null default '[]',
      created_at timestamptz not null default now()
    );
    create table if not exists users (
      id uuid primary key default gen_random_uuid(),
      family_id uuid not null references families(id) on delete cascade,
      name text not null,
      email text not null,
      password_hash text not null,
      role text not null default 'member',
      created_at timestamptz not null default now()
    );
    create unique index if not exists users_email_idx on users (lower(email));
    alter table users add column if not exists google_sub text;
    alter table users add column if not exists pw_set boolean not null default true;
    create unique index if not exists users_google_idx on users (google_sub) where google_sub is not null;
    create table if not exists sessions (
      token_hash text primary key,
      user_id uuid not null references users(id) on delete cascade,
      expires_at timestamptz not null
    );
    create table if not exists invites (
      token_hash text primary key,
      family_id uuid not null references families(id) on delete cascade,
      created_by uuid references users(id) on delete set null,
      expires_at timestamptz not null,
      used_at timestamptz
    );
    create table if not exists feeds (
      id uuid primary key default gen_random_uuid(),
      family_id uuid not null references families(id) on delete cascade,
      name text not null,
      url text not null,
      who jsonb not null default '[]',
      last_sync timestamptz,
      last_error text,
      event_count int not null default 0,
      created_at timestamptz not null default now()
    );
    -- Google Kalender: tilgang lagres kryptert, og hver valgt kalender blir et abonnement (feeds.kind = 'gcal')
    create table if not exists google_tokens (
      id uuid primary key default gen_random_uuid(),
      family_id uuid not null references families(id) on delete cascade,
      user_id uuid references users(id) on delete cascade,
      email text not null default '',
      refresh_enc text not null,
      created_at timestamptz not null default now()
    );
    alter table feeds add column if not exists kind text not null default 'ics';
    alter table feeds add column if not exists gcal_id text;
    alter table feeds add column if not exists token_id uuid references google_tokens(id) on delete cascade;
    alter table users add column if not exists kind text not null default 'parent';
    alter table users add column if not exists member_id text;
    alter table invites add column if not exists kind text not null default 'parent';
    alter table families add column if not exists settings jsonb not null default '{}';
    create table if not exists chores (
      id text not null,
      family_id uuid not null references families(id) on delete cascade,
      data jsonb not null,
      updated_at timestamptz not null default now(),
      primary key (family_id, id)
    );
    create table if not exists chore_runs (
      family_id uuid not null references families(id) on delete cascade,
      chore_id text not null,
      week text not null,
      member_id text not null,
      status text not null,
      claimed_at timestamptz,
      done_at timestamptz,
      photo_id uuid,
      reviewed_by uuid references users(id) on delete set null,
      reviewed_at timestamptz,
      comment text,
      primary key (family_id, chore_id, week)
    );
    alter table chore_runs add column if not exists direct boolean not null default false;
    -- Oppgaver som gjøres flere ganger i uken: én rad per gang (n = 1, 2, …)
    alter table chore_runs add column if not exists n smallint not null default 1;
    do $$ begin
      if not exists (select 1 from information_schema.key_column_usage
                     where table_schema = current_schema() and table_name = 'chore_runs' and constraint_name = 'chore_runs_pkey' and column_name = 'n') then
        alter table chore_runs drop constraint chore_runs_pkey;
        alter table chore_runs add primary key (family_id, chore_id, week, n);
      end if;
    end $$;
    create table if not exists photos (
      id uuid primary key default gen_random_uuid(),
      family_id uuid not null references families(id) on delete cascade,
      data bytea not null,
      created_at timestamptz not null default now()
    );
    create table if not exists payouts (
      family_id uuid not null references families(id) on delete cascade,
      member_id text not null,
      week text not null,
      amount int not null,
      paid_by uuid references users(id) on delete set null,
      paid_at timestamptz not null default now(),
      primary key (family_id, member_id, week)
    );
    create table if not exists password_resets (
      token_hash text primary key,
      user_id uuid not null references users(id) on delete cascade,
      expires_at timestamptz not null,
      used_at timestamptz
    );
    create table if not exists activity (
      user_id uuid not null references users(id) on delete cascade,
      family_id uuid not null references families(id) on delete cascade,
      day date not null,
      opens int not null default 1,
      primary key (user_id, day)
    );
    create table if not exists help_requests (
      id uuid primary key default gen_random_uuid(),
      family_id uuid not null references families(id) on delete cascade,
      target_id text not null,
      date text not null,
      what text not null,
      status text not null default 'open',
      accepted_helper text,
      accepted_name text,
      accepted_at timestamptz,
      created_by uuid references users(id) on delete set null,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null
    );
    alter table help_requests add column if not exists targets jsonb;
    create table if not exists help_links (
      token_hash text primary key,
      request_id uuid not null references help_requests(id) on delete cascade,
      helper_id text not null,
      helper_name text not null,
      answer text,
      answered_at timestamptz
    );
    create table if not exists skips (
      family_id uuid not null references families(id) on delete cascade,
      target_id text not null,
      date text not null,
      user_id uuid references users(id) on delete set null,
      created_at timestamptz not null default now(),
      primary key (family_id, target_id, date)
    );
    create table if not exists app_status (
      id int primary key default 1,
      message text not null default '',
      level text not null default 'info',
      updated_at timestamptz not null default now()
    );
    create table if not exists confirmations (
      family_id uuid not null references families(id) on delete cascade,
      event_id text not null,
      date text not null,
      user_id uuid not null references users(id) on delete cascade,
      created_at timestamptz not null default now(),
      primary key (family_id, event_id, date)
    );
    create table if not exists notes (
      id text not null,
      family_id uuid not null references families(id) on delete cascade,
      data jsonb not null,
      updated_at timestamptz not null default now(),
      primary key (family_id, id)
    );
    create table if not exists events (
      id text not null,
      family_id uuid not null references families(id) on delete cascade,
      data jsonb not null,
      updated_at timestamptz not null default now(),
      primary key (family_id, id)
    );
  `);
}

// ---------- helpers ----------
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const token = () => crypto.randomBytes(32).toString("base64url");
const COLORS = 6;

function cookieOpts(maxAgeMs) {
  return { httpOnly: true, sameSite: "lax", secure: PROD, maxAge: maxAgeMs, path: "/" };
}
function parseCookies(header) {
  const out = {};
  (header || "").split(";").forEach((p) => {
    const i = p.indexOf("=");
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function setSessionCookie(res, value, maxAgeMs) {
  const o = cookieOpts(maxAgeMs);
  const parts = [`fl_sess=${encodeURIComponent(value)}`, `Path=/`, `Max-Age=${Math.floor(o.maxAge / 1000)}`, `HttpOnly`, `SameSite=Lax`];
  if (o.secure) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

async function createSession(res, userId) {
  const t = token();
  await pool.query(
    `insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + interval '${SESSION_DAYS} days')`,
    [sha(t), userId]
  );
  setSessionCookie(res, t, SESSION_DAYS * 864e5);
}

const clean = (v, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

// Simple in-memory throttle for login/register (per IP + route)
const hits = new Map();
function throttle(limit, windowMs) {
  return (req, res, next) => {
    const key = req.ip + req.path;
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= limit) return res.status(429).json({ error: "For mange forsøk. Vent noen minutter og prøv igjen." });
    arr.push(now);
    hits.set(key, arr);
    next();
  };
}

// ---------- app ----------
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Når databasen ikke svarer ved oppstart, kjører appen likevel videre: den viser en
// vennlig feilside, /healthz svarer 503, og den prøver å koble til igjen hvert 15. sekund.
let dbReady = false, dbError = "";
app.use((req, res, next) => {
  if (req.path === "/robots.txt") return res.type("text/plain").send("User-agent: *\nDisallow: /h/\nDisallow: /api/\nDisallow: /admin\n");
  if (dbReady || req.path === "/healthz" || req.path === "/livez" || /\.(png|svg|ico|webmanifest|js|css|woff2?)$/.test(req.path)) return next();
  res.setHeader("Cache-Control", "no-store");
  if (req.path.startsWith("/api/")) return res.status(503).json({ error: "Tumli er utilgjengelig akkurat nå. Prøv igjen om litt." });
  res.status(503).type("html").send(`<!doctype html><html lang="nb"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30"><title>Tumli</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#F1F4F3;color:#16302B;font:17px/1.5 system-ui,sans-serif;padding:24px}@media (prefers-color-scheme:dark){body{background:#0E1917;color:#E3ECE9}}main{max-width:420px}h1{font-size:1.6rem;margin:0 0 8px}p{margin:0 0 10px;opacity:.8}</style></head>
<body><main><h1>Tumli er nede akkurat nå</h1><p>Vi får ikke kontakt med databasen. Ingenting av det du har lagt inn er borte.</p><p>Siden prøver igjen av seg selv hvert 30. sekund.</p></main></body></html>`);
});
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Frame-Options", "DENY");
  next();
});
app.use(express.json({ limit: "8mb" }));

// CSRF guard: state-changing API calls must come from our own page (custom header + same-origin cookie)
app.use("/api", (req, res, next) => {
  if (req.method !== "GET" && req.get("X-FL") !== "1") return res.status(403).json({ error: "Ugyldig forespørsel." });
  next();
});

async function auth(req, res, next) {
  const t = parseCookies(req.headers.cookie).fl_sess;
  if (!t) return res.status(401).json({ error: "Ikke innlogget." });
  const { rows } = await pool.query(
    `select u.id, u.name, u.email, u.role, u.family_id, u.kind, u.member_id, u.pw_set, (u.google_sub is not null) as google
       from sessions s join users u on u.id = s.user_id
      where s.token_hash = $1 and s.expires_at > now()`,
    [sha(t)]
  );
  if (!rows[0]) return res.status(401).json({ error: "Ikke innlogget." });
  req.user = rows[0];
  req.sessionHash = sha(t);
  next();
}
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

async function familyPayload(user) {
  const f = await pool.query(`select id, name, members, settings from families where id = $1`, [user.family_id]);
  const members = f.rows[0].members || [];
  // Koble kontoen til en person i familien (første gang: på fornavn)
  if (!user.member_id || !members.some((m) => m.id === user.member_id)) {
    const first = String(user.name).split(/\s+/)[0].toLowerCase();
    const m = members.find((x) => String(x.name).split(/\s+/)[0].toLowerCase() === first);
    user.member_id = m ? m.id : null;
    if (m) await pool.query(`update users set member_id = $1 where id = $2`, [m.id, user.id]);
  }
  const people = await pool.query(`select id, name, email, role, kind, member_id from users where family_id = $1 order by created_at`, [user.family_id]);
  return {
    user: { id: user.id, name: user.name, email: user.email, role: user.role, kind: user.kind || "parent", memberId: user.member_id, hasPassword: user.pw_set !== false, google: !!user.google },
    family: { name: f.rows[0].name, members, accounts: people.rows.map((a) => ({ id: a.id, name: a.name, email: a.email, role: a.role, kind: a.kind, memberId: a.member_id })), settings: f.rows[0].settings || {} },
    imageReading: !!ANTHROPIC_API_KEY,
    placesSearch: !!GOOGLE_MAPS_API_KEY,
  };
}

// Register: with a valid invite you join that family, otherwise a new family is created
// Ny bruker: bli med i familien fra en invitasjon, eller lag en ny familie (kjøres i en transaksjon)
async function joinOrCreateFamily(client, name, invite) {
    let familyId, role = "owner", kind = "parent", memberId = null;
  if (invite) {
    const inv = await client.query(
      `select family_id, kind from invites where token_hash = $1 and expires_at > now() and used_at is null for update`,
      [sha(invite)]
    );
    if (!inv.rows[0]) return { error: "Invitasjonen er brukt eller utløpt. Be om en ny lenke." };
    familyId = inv.rows[0].family_id;
    role = "member";
    kind = inv.rows[0].kind === "child" ? "child" : "parent";
    await client.query(`update invites set used_at = now() where token_hash = $1`, [sha(invite)]);
    // Add the new person to the calendar's family list if they aren't there yet
    const f = await client.query(`select members from families where id = $1`, [familyId]);
    const members = f.rows[0].members || [];
    const first = name.split(/\s+/)[0].toLowerCase();
    const existing = members.find((m) => String(m.name).split(/\s+/)[0].toLowerCase() === first);
    if (existing) {
      memberId = existing.id;
      if (kind === "child" && !existing.kid) { existing.kid = true; await client.query(`update families set members = $1 where id = $2`, [JSON.stringify(members), familyId]); }
    } else {
      memberId = "m" + crypto.randomBytes(4).toString("hex");
      members.push({ id: memberId, name: name.split(/\s+/)[0], c: (members.length % COLORS) + 1, ...(kind === "child" ? { kid: true } : {}) });
      await client.query(`update families set members = $1 where id = $2`, [JSON.stringify(members), familyId]);
    }
  } else {
    const surname = name.split(/\s+/).length > 1 ? name.split(/\s+/).slice(-1)[0] : name;
    memberId = "m" + crypto.randomBytes(4).toString("hex");
    const members = [{ id: memberId, name: name.split(/\s+/)[0], c: 1 }];
    const f = await client.query(`insert into families (name, members) values ($1, $2) returning id`, ["Familien " + surname, JSON.stringify(members)]);
    familyId = f.rows[0].id;
  }
  return { familyId, role, kind, memberId };
}

app.post("/api/register", throttle(10, 15 * 60e3), wrap(async (req, res) => {
  const name = clean(req.body.name, 60);
  const email = clean(req.body.email, 200).toLowerCase();
  const password = typeof req.body.password === "string" ? req.body.password : "";
  const invite = clean(req.body.invite, 100);
  if (!name) return res.status(400).json({ error: "Skriv inn navnet ditt." });
  if (!validEmail(email)) return res.status(400).json({ error: "E-postadressen ser ikke riktig ut." });
  if (password.length < 8) return res.status(400).json({ error: "Passordet må ha minst 8 tegn." });

  const client = await pool.connect();
  try {
    await client.query("begin");
    const exists = await client.query(`select 1 from users where lower(email) = $1`, [email]);
    if (exists.rows[0]) { await client.query("rollback"); return res.status(409).json({ error: "Det finnes allerede en konto med denne e-posten. Logg inn i stedet." }); }

    const j = await joinOrCreateFamily(client, name, invite);
    if (j.error) { await client.query("rollback"); return res.status(400).json({ error: j.error }); }
    const { familyId, role, kind, memberId } = j;
    const hash = await bcrypt.hash(password, 11);
    const u = await client.query(
      `insert into users (family_id, name, email, password_hash, role, kind, member_id) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [familyId, name, email, hash, role, kind, memberId]
    );
    await client.query("commit");
    await createSession(res, u.rows[0].id);
    res.json({ ok: true });
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

app.post("/api/login", throttle(10, 15 * 60e3), wrap(async (req, res) => {
  const email = clean(req.body.email, 200).toLowerCase();
  const password = typeof req.body.password === "string" ? req.body.password : "";
  const { rows } = await pool.query(`select id, password_hash from users where lower(email) = $1`, [email]);
  const ok = rows[0] && (await bcrypt.compare(password, rows[0].password_hash));
  if (!ok) return res.status(401).json({ error: "Feil e-post eller passord." });
  await createSession(res, rows[0].id);
  res.json({ ok: true });
}));

app.post("/api/logout", wrap(async (req, res) => {
  const t = parseCookies(req.headers.cookie).fl_sess;
  if (t) await pool.query(`delete from sessions where token_hash = $1`, [sha(t)]);
  setSessionCookie(res, "", 0);
  res.json({ ok: true });
}));

app.get("/api/me", wrap(auth), wrap(async (req, res) => {
  // Anonym bruksstatistikk: bare at kontoen var aktiv denne dagen (norsk tid), ikke hva som ble gjort
  pool.query(
    `insert into activity (user_id, family_id, day) values ($1, $2, (now() at time zone 'Europe/Oslo')::date)
     on conflict (user_id, day) do update set opens = activity.opens + 1`,
    [req.user.id, req.user.family_id]
  ).catch(() => {});
  const out = await familyPayload(req.user);
  out.user.isAdmin = ADMIN_EMAILS.includes(String(req.user.email).toLowerCase());
  out.status = await currentStatus();
  res.json(out);
}));

// ---------- Fjerne kontoer ----------
// En forelder kan fjerne en annen konto fra familien (ikke seg selv og ikke den som opprettet familien)
app.delete("/api/accounts/:id", wrap(auth), parentOnly, wrap(async (req, res) => {
  const id = clean(req.params.id, 40);
  if (id === req.user.id) return res.status(400).json({ error: "Bruk «Slett min konto» for å slette din egen konto." });
  const { rows } = await pool.query(`select role from users where id::text = $1 and family_id = $2`, [id, req.user.family_id]);
  if (!rows[0]) return res.status(404).json({ error: "Fant ikke kontoen." });
  if (rows[0].role === "owner") return res.status(403).json({ error: "Den som opprettet familien kan ikke fjernes av andre." });
  await pool.query(`delete from users where id::text = $1 and family_id = $2`, [id, req.user.family_id]);
  res.json({ ok: true });
}));

// Slett min konto (krav fra Apple og GDPR). Er du alene, slettes hele familien med alt innhold.
app.post("/api/me/delete", throttle(5, 15 * 60e3), wrap(auth), wrap(async (req, res) => {
  const password = typeof req.body.password === "string" ? req.body.password : "";
  const u = await pool.query(`select password_hash, pw_set from users where id = $1`, [req.user.id]);
  if (u.rows[0].pw_set === false) { // Google-konto uten passord: bekreft med ordet SLETT
    if (String(req.body.confirm || "").trim().toUpperCase() !== "SLETT") return res.status(400).json({ error: "Skriv SLETT for å bekrefte." });
  } else if (!(await bcrypt.compare(password, u.rows[0].password_hash))) return res.status(401).json({ error: "Feil passord." });
  const others = await pool.query(`select id, kind, role from users where family_id = $1 and id <> $2 order by created_at`, [req.user.family_id, req.user.id]);
  const client = await pool.connect();
  try {
    await client.query("begin");
    if (!others.rows.length) {
      await client.query(`delete from families where id = $1`, [req.user.family_id]); // sletter alt i familien
    } else {
      if (req.user.role === "owner") {
        const heir = others.rows.find((o) => o.kind !== "child");
        if (!heir) { await client.query("rollback"); return res.status(400).json({ error: "Familien må ha minst én forelder. Fjern barnekontoene først, eller inviter en annen forelder." }); }
        await client.query(`update users set role = 'owner' where id = $1`, [heir.id]);
      }
      await client.query(`delete from users where id = $1`, [req.user.id]);
    }
    await client.query("commit");
  } catch (e) { await client.query("rollback").catch(() => {}); throw e; } finally { client.release(); }
  setSessionCookie(res, "", 0);
  res.json({ ok: true, familyDeleted: !others.rows.length });
}));

// ---------- Glemt passord ----------
async function sendMail(to, subject, text, html) {
  if (!RESEND_API_KEY) { console.log(`[e-post ikke satt opp] Til ${to}: ${subject}\n${text}`); return false; }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, text, html }),
  });
  if (!r.ok) { console.error("E-post feilet", r.status, (await r.text()).slice(0, 300)); return false; }
  return true;
}
app.post("/api/password/forgot", throttle(5, 15 * 60e3), wrap(async (req, res) => {
  const email = clean(req.body.email, 200).toLowerCase();
  const generic = { ok: true, message: "Hvis det finnes en konto med denne e-posten, har vi sendt en lenke for å lage nytt passord. Sjekk også søppelpost." };
  if (!validEmail(email)) return res.status(400).json({ error: "E-postadressen ser ikke riktig ut." });
  const { rows } = await pool.query(`select id, name from users where lower(email) = $1`, [email]);
  if (!rows[0]) return res.json(generic);
  // Maks 3 aktive lenker per konto
  const recent = await pool.query(`select count(*)::int n from password_resets where user_id = $1 and expires_at > now() and used_at is null`, [rows[0].id]);
  if (recent.rows[0].n >= 3) return res.json(generic);
  const t = token();
  await pool.query(`insert into password_resets (token_hash, user_id, expires_at) values ($1, $2, now() + interval '1 hour')`, [sha(t), rows[0].id]);
  const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get("host")}`;
  const link = `${base}/?reset=${t}`;
  const first = String(rows[0].name).split(/\s+/)[0];
  const text = `Hei ${first}!\n\nNoen (forhåpentligvis du) ba om å lage nytt passord til Tumli.\n\nÅpne denne lenken innen 1 time:\n${link}\n\nHar du ikke bedt om dette, kan du se bort fra e-posten. Passordet ditt er ikke endret.\n\nHilsen Familielogistikk`;
  const html = `<p>Hei ${first.replace(/[<>&]/g, "")}!</p><p>Noen (forhåpentligvis du) ba om å lage nytt passord til Tumli.</p><p><a href="${link}" style="display:inline-block;background:#16302B;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:bold">Lag nytt passord</a></p><p>Lenken virker i 1 time. Har du ikke bedt om dette, kan du se bort fra e-posten. Passordet ditt er ikke endret.</p><p>Hilsen Familielogistikk</p>`;
  await sendMail(email, "Lag nytt passord til Tumli", text, html);
  res.json(generic);
}));
app.get("/api/password/reset/:token", wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select u.email from password_resets r join users u on u.id = r.user_id where r.token_hash = $1 and r.expires_at > now() and r.used_at is null`,
    [sha(clean(req.params.token, 100))]
  );
  if (!rows[0]) return res.status(404).json({ error: "Lenken er brukt eller utløpt. Be om en ny." });
  res.json({ email: rows[0].email });
}));
app.post("/api/password/reset", throttle(10, 15 * 60e3), wrap(async (req, res) => {
  const t = clean(req.body.token, 100);
  const password = typeof req.body.password === "string" ? req.body.password : "";
  if (password.length < 8) return res.status(400).json({ error: "Passordet må ha minst 8 tegn." });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query(
      `select user_id from password_resets where token_hash = $1 and expires_at > now() and used_at is null for update`, [sha(t)]
    );
    if (!rows[0]) { await client.query("rollback"); return res.status(400).json({ error: "Lenken er brukt eller utløpt. Be om en ny." }); }
    const uid = rows[0].user_id;
    await client.query(`update users set password_hash = $1, pw_set = true where id = $2`, [await bcrypt.hash(password, 11), uid]);
    await client.query(`update password_resets set used_at = now() where user_id = $1 and used_at is null`, [uid]);
    await client.query(`delete from sessions where user_id = $1`, [uid]); // logg ut alle andre steder
    await client.query("commit");
    await createSession(res, uid);
    res.json({ ok: true });
  } catch (e) { await client.query("rollback").catch(() => {}); throw e; } finally { client.release(); }
}));

// ---------- Bruksstatistikk (kun for ADMIN_EMAILS, bare tall) ----------
app.get("/api/admin/stats", wrap(auth), wrap(async (req, res) => {
  if (!ADMIN_EMAILS.includes(String(req.user.email).toLowerCase())) return res.status(403).json({ error: "Ingen tilgang." });
  const q = async (sql, args = []) => (await pool.query(sql, args)).rows;
  const today = `(now() at time zone 'Europe/Oslo')::date`;
  const [totals] = await q(`select
      (select count(*)::int from families) families,
      (select count(*)::int from users) accounts,
      (select count(*)::int from users where kind = 'child') child_accounts,
      (select count(*)::int from families where created_at > now() - interval '7 days') new_families_7d`);
  const daily = await q(`select to_char(d::date, 'YYYY-MM-DD') as day,
      (select count(distinct family_id)::int from activity a where a.day = d::date) families,
      (select count(distinct user_id)::int from activity a where a.day = d::date) users
    from generate_series(${today} - 29, ${today}, interval '1 day') d order by d`);
  const [act] = await q(`select
      (select count(distinct family_id)::int from activity where day > ${today} - 7) wau_families,
      (select count(distinct family_id)::int from activity where day > ${today} - 30) mau_families,
      (select count(*)::int from (select family_id from activity where day > ${today} - 7 group by family_id having count(distinct day) >= 4) x) engaged_families,
      (select count(*)::int from (select family_id from activity where day > ${today} - 7 group by family_id having count(distinct user_id) >= 2) x) multi_user_families`);
  const [feat] = await q(`select
      (select count(*)::int from events where updated_at > now() - interval '7 days' and id not like 'f\_%') events_7d,
      (select count(*)::int from notes where updated_at > now() - interval '7 days') notes_7d,
      (select count(*)::int from confirmations where created_at > now() - interval '7 days') confirmations_7d,
      (select count(*)::int from chore_runs where done_at > now() - interval '7 days') chores_done_7d,
      (select count(*)::int from chores) chores_total,
      (select count(*)::int from feeds) feeds_total,
      (select count(distinct family_id)::int from feeds) families_with_feeds,
      (select count(distinct family_id)::int from chores) families_with_chores`);
  const families = await q(`select substr(md5(f.id::text), 1, 6) as ref, to_char(f.created_at at time zone 'Europe/Oslo', 'YYYY-MM-DD') as created,
      (select count(*)::int from users u where u.family_id = f.id) accounts,
      (select count(distinct day)::int from activity a where a.family_id = f.id and a.day > ${today} - 7) days_7d,
      (select to_char(max(day), 'YYYY-MM-DD') from activity a where a.family_id = f.id) last_seen
    from families f order by days_7d desc, created desc limit 200`);
  res.json({ totals, active: act, features: feat, daily, families });
}));

function parentOnly(req, res, next) { return req.user.kind === "child" ? res.status(403).json({ error: "Bare foreldre kan gjøre dette." }) : next(); }

app.put("/api/family", wrap(auth), parentOnly, wrap(async (req, res) => {
  const list = Array.isArray(req.body.members) ? req.body.members : null;
  if (!list || !list.length || list.length > 20) return res.status(400).json({ error: "Familien må ha mellom 1 og 20 personer." });
  const members = list.map((m) => ({
    id: clean(m.id, 40) || "m" + crypto.randomBytes(4).toString("hex"),
    name: clean(m.name, 40),
    c: Math.min(Math.max(parseInt(m.c, 10) || 1, 1), COLORS),
    ...(m.kid ? { kid: true } : {}),
  })).filter((m) => m.name);
  const name = clean(req.body.name, 60);
  // Personer som fjernes: hentetider for dem slettes, og kontoer kobles fra
  const keep = new Set(members.map((m) => m.id));
  const cur = await pool.query(`select settings from families where id = $1`, [req.user.family_id]);
  const pk = ((cur.rows[0].settings || {}).pickups || []).filter((p) => keep.has(p.memberId));
  await pool.query(`update families set settings = jsonb_set(coalesce(settings, '{}'), '{pickups}', $2::jsonb) where id = $1`, [req.user.family_id, JSON.stringify(pk)]);
  await pool.query(`update users set member_id = null where family_id = $1 and member_id is not null and not (member_id = any($2::text[]))`, [req.user.family_id, [...keep]]);
  await pool.query(`update families set members = $1${name ? ", name = $3" : ""} where id = $2`,
    name ? [JSON.stringify(members), req.user.family_id, name] : [JSON.stringify(members), req.user.family_id]);
  res.json(await familyPayload(req.user));
}));

// Invites: any account in the family may create a link; it works once and expires after 7 days
app.post("/api/invites", wrap(auth), parentOnly, wrap(async (req, res) => {
  const t = token();
  const kind = req.body && req.body.kind === "child" ? "child" : "parent";
  await pool.query(
    `insert into invites (token_hash, family_id, created_by, expires_at, kind) values ($1, $2, $3, now() + interval '${INVITE_DAYS} days', $4)`,
    [sha(t), req.user.family_id, req.user.id, kind]
  );
  const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get("host")}`;
  res.json({ url: `${base}/?invite=${t}`, days: INVITE_DAYS });
}));

app.get("/api/invites/:token", wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select f.name, u.name as inviter, i.kind from invites i join families f on f.id = i.family_id
       left join users u on u.id = i.created_by
      where i.token_hash = $1 and i.expires_at > now() and i.used_at is null`,
    [sha(clean(req.params.token, 100))]
  );
  if (!rows[0]) return res.status(404).json({ error: "Invitasjonen er brukt eller utløpt." });
  res.json({ family: rows[0].name, inviter: rows[0].inviter, kind: rows[0].kind });
}));

// Events
const EVENT_FIELDS = ["title", "date", "start", "end", "who", "place", "address", "mapsUrl", "placeId", "note", "remind", "repeat", "sms", "example", "created"];
function cleanEvent(b) {
  const o = {};
  for (const k of EVENT_FIELDS) if (b[k] !== undefined) o[k] = b[k];
  o.title = clean(o.title, 120);
  o.date = /^\d{4}-\d{2}-\d{2}$/.test(o.date) ? o.date : "";
  o.start = /^\d{2}:\d{2}$/.test(o.start) ? o.start : "";
  o.end = /^\d{2}:\d{2}$/.test(o.end) ? o.end : "";
  o.who = Array.isArray(o.who) ? o.who.map((x) => clean(String(x), 40)).slice(0, 20) : [];
  o.place = clean(o.place, 200);
  o.address = clean(o.address, 300);
  o.mapsUrl = /^https:\/\/(www\.)?(google\.[a-z.]+\/maps|maps\.google\.[a-z.]+|maps\.app\.goo\.gl)\//.test(o.mapsUrl || "") ? clean(o.mapsUrl, 500) : "";
  o.placeId = clean(o.placeId, 300);
  o.note = clean(o.note, 600);
  o.remind = clean(o.remind, 20);
  o.repeat = ["", "weekly", "biweekly"].includes(o.repeat) ? o.repeat : "";
  o.sms = clean(o.sms, 1200);
  o.example = !!o.example;
  o.created = Number(o.created) || Date.now();
  return o;
}

// Beskjeder: short messages from a family member that show on the board for one day
function cleanNote(b) {
  return {
    date: /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : "",
    who: clean(String(b.who || ""), 40),
    text: clean(b.text, 280),
    created: Number(b.created) || Date.now(),
  };
}
app.get("/api/notes", wrap(auth), wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select id, data from notes where family_id = $1 and data->>'date' >= to_char(now() - interval '7 days', 'YYYY-MM-DD')`,
    [req.user.family_id]
  );
  res.json({ notes: rows.map((r) => ({ id: r.id, ...r.data })) });
}));
app.put("/api/notes/:id", wrap(auth), wrap(async (req, res) => {
  const id = clean(req.params.id, 60);
  const data = cleanNote(req.body || {});
  if (!id || !data.text || !data.date) return res.status(400).json({ error: "Beskjeden må ha tekst og dato." });
  await pool.query(
    `insert into notes (id, family_id, data, updated_at) values ($1, $2, $3, now())
     on conflict (family_id, id) do update set data = excluded.data, updated_at = now()`,
    [id, req.user.family_id, JSON.stringify(data)]
  );
  res.json({ ok: true });
}));
app.delete("/api/notes/:id", wrap(auth), wrap(async (req, res) => {
  await pool.query(`delete from notes where family_id = $1 and id = $2`, [req.user.family_id, clean(req.params.id, 60)]);
  res.json({ ok: true });
}));

app.get("/api/events", wrap(auth), wrap(async (req, res) => {
  const { rows } = await pool.query(`select id, data from events where family_id = $1`, [req.user.family_id]);
  const c = await pool.query(
    `select c.event_id, c.date, c.user_id, u.name, c.created_at from confirmations c join users u on u.id = c.user_id
      where c.family_id = $1 and c.date >= to_char(now() - interval '14 days', 'YYYY-MM-DD')`,
    [req.user.family_id]
  );
  const sk = await pool.query(`select target_id, date from skips where family_id = $1 and date >= to_char(now() - interval '14 days', 'YYYY-MM-DD')`, [req.user.family_id]);
  res.json({
    skips: sk.rows.map((r) => ({ targetId: r.target_id, date: r.date })),
    events: rows.map((r) => ({ id: r.id, ...r.data })),
    confirmations: c.rows.map((r) => ({ eventId: r.event_id, date: r.date, userId: r.user_id, name: r.name, at: r.created_at })),
  });
}));

// Fjern for én dag (sykdom, avlyst): skjuler bare denne forekomsten, faste avtaler fremover er uendret
app.post("/api/skips", wrap(auth), wrap(async (req, res) => {
  const targetId = clean(req.body.targetId, 60), date = clean(req.body.date, 10);
  if (!targetId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "Ugyldig avtale." });
  await pool.query(`insert into skips (family_id, target_id, date, user_id) values ($1, $2, $3, $4) on conflict do nothing`, [req.user.family_id, targetId, date, req.user.id]);
  // Åpne forespørsler om hjelp som bare gjaldt denne, lukkes
  await pool.query(`update help_requests set status = 'closed' where family_id = $1 and date = $2 and status <> 'closed' and coalesce(targets, jsonb_build_array(target_id)) = jsonb_build_array($3::text)`, [req.user.family_id, date, targetId]);
  res.json({ ok: true });
}));
app.delete("/api/skips", wrap(auth), wrap(async (req, res) => {
  await pool.query(`delete from skips where family_id = $1 and target_id = $2 and date = $3`, [req.user.family_id, clean(String(req.query.targetId || ""), 60), clean(String(req.query.date || ""), 10)]);
  res.json({ ok: true });
}));

// Bekreftelse: «jeg tar den» for én avtale på én dag (virker også for gjentakelser og abonnement)
app.post("/api/confirmations", wrap(auth), wrap(async (req, res) => {
  const eventId = clean(req.body.eventId, 60), date = clean(req.body.date, 10);
  if (!eventId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "Ugyldig avtale." });
  if (eventId.startsWith("p_")) {
    const f = await pool.query(`select settings from families where id = $1`, [req.user.family_id]);
    const list = (f.rows[0].settings && f.rows[0].settings.pickups) || [];
    if (!list.some((p) => "p_" + p.id === eventId)) return res.status(404).json({ error: "Fant ikke hentetiden." });
  } else {
    const ev = await pool.query(`select 1 from events where family_id = $1 and id = $2`, [req.user.family_id, eventId]);
    if (!ev.rows[0]) return res.status(404).json({ error: "Fant ikke avtalen." });
  }
  await pool.query(
    `insert into confirmations (family_id, event_id, date, user_id) values ($1, $2, $3, $4)
     on conflict (family_id, event_id, date) do update set user_id = excluded.user_id, created_at = now()`,
    [req.user.family_id, eventId, date, req.user.id]
  );
  res.json({ ok: true, confirmation: { eventId, date, userId: req.user.id, name: req.user.name, at: new Date().toISOString() } });
}));
app.delete("/api/confirmations", wrap(auth), wrap(async (req, res) => {
  const eventId = clean(String(req.query.eventId || ""), 60), date = clean(String(req.query.date || ""), 10);
  await pool.query(`delete from confirmations where family_id = $1 and event_id = $2 and date = $3`, [req.user.family_id, eventId, date]);
  res.json({ ok: true });
}));

app.put("/api/events/:id", wrap(auth), wrap(async (req, res) => {
  const id = clean(req.params.id, 60);
  if (id.startsWith("f_")) return res.status(400).json({ error: "Avtaler fra et kalenderabonnement endres i kilden, for eksempel i Spond." });
  const data = cleanEvent(req.body || {});
  if (!id || !data.title || !data.date) return res.status(400).json({ error: "Avtalen må ha tittel og dato." });
  const count = await pool.query(`select count(*)::int as n from events where family_id = $1`, [req.user.family_id]);
  if (count.rows[0].n > 5000) return res.status(400).json({ error: "Kalenderen er full. Slett gamle avtaler først." });
  await pool.query(
    `insert into events (id, family_id, data, updated_at) values ($1, $2, $3, now())
     on conflict (family_id, id) do update set data = excluded.data, updated_at = now()`,
    [id, req.user.family_id, JSON.stringify(data)]
  );
  res.json({ ok: true });
}));

app.delete("/api/events/:id", wrap(auth), wrap(async (req, res) => {
  if (clean(req.params.id, 60).startsWith("f_")) return res.status(400).json({ error: "Avtaler fra et kalenderabonnement slettes i kilden." });
  await pool.query(`delete from events where family_id = $1 and id = $2`, [req.user.family_id, clean(req.params.id, 60)]);
  res.json({ ok: true });
}));

// Image reading through the Claude API (only when ANTHROPIC_API_KEY is set)
app.post("/api/read-image", throttle(30, 60 * 60e3), wrap(auth), wrap(async (req, res) => {
  if (!ANTHROPIC_API_KEY) return res.status(503).json({ error: "Bildelesing er ikke slått på." });
  const { image, mediaType, today, weekday } = req.body || {};
  if (typeof image !== "string" || image.length > 7_000_000) return res.status(400).json({ error: "Bildet er for stort." });
  if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mediaType)) return res.status(400).json({ error: "Bruk et JPEG-, PNG-, WebP- eller GIF-bilde." });
  const fam = await pool.query(`select members from families where id = $1`, [req.user.family_id]);
  const names = (fam.rows[0].members || []).map((m) => m.name).join(", ");
  const prompt = `Bildet er et skjermbilde eller foto av en avtale, innkalling, timebekreftelse, invitasjon eller lignende (for eksempel fra Spond, SMS, e-post eller et skolebrev). Dagens dato er ${clean(today, 10)} (${clean(weekday, 12)}).
Finn avtalen og svar KUN med ett JSON-objekt med disse feltene:
{"title": kort norsk tittel, maks 40 tegn,
 "date": "YYYY-MM-DD",
 "start": "HH:MM" (oppmøtetid hvis den står, ellers starttid),
 "end": "HH:MM" eller "",
 "place": sted og adresse, eller "",
 "who": [fulle navn på personene avtalen gjelder, f.eks. «svarer på vegne av»],
 "note": kort notat med viktige detaljer som faktisk starttid etter oppmøte, svarfrist, hva man skal ha med, gruppe/lag (maks 160 tegn),
 "summary": én kort setning om hva bildet viser}
Bruk "" eller [] for det du ikke finner. Mangler årstall, velg første mulige dato fra og med i dag. Familiens navn i kalenderen: ${names}.`;

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 800,
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
        { type: "text", text: prompt },
      ] }],
    }),
  });
  if (!r.ok) {
    console.error("Claude API", r.status, (await r.text()).slice(0, 300));
    return res.status(502).json({ error: r.status === 429 ? "For mange forespørsler akkurat nå. Prøv igjen om litt." : "Bildelesingen feilet. Prøv igjen." });
  }
  const out = await r.json();
  const text = (out.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
  const m = text.match(/\{[\s\S]*\}/);
  try { res.json(JSON.parse(m ? m[0] : text)); }
  catch { res.status(422).json({ error: "Fant ingen tydelig avtale i bildet. Prøv igjen, eller skriv den inn selv." }); }
}));

function googleHint(status, reason) {
  const t = (reason || "").toLowerCase();
  if (t.includes("referer") || t.includes("referrer")) return "Google-nøkkelen er låst til nettsider. Endre «Application restrictions» til «None» (eller IP) i Google Cloud.";
  if (t.includes("has not been used") || t.includes("disabled") || t.includes("service_disabled")) return "Places API (New) er ikke slått på i Google Cloud-prosjektet.";
  if (t.includes("billing")) return "Google Cloud-prosjektet mangler betalingskonto.";
  if (t.includes("api key not valid") || t.includes("api_key_invalid")) return "Google-nøkkelen er ugyldig. Sjekk at hele nøkkelen er limt inn i Render.";
  if (t.includes("blocked") || status === 403) return "Google-nøkkelen har ikke tilgang til Places API (New). Sjekk «API restrictions».";
  return "Stedssøket svarer ikke akkurat nå.";
}

// Place search through Google Places API (New). Session tokens group typing + selection into one billed session.
const NORWAY_BIAS = { rectangle: { low: { latitude: 57.9, longitude: 4.5 }, high: { latitude: 71.2, longitude: 31.2 } } };
app.get("/api/places/autocomplete", throttle(400, 60 * 60e3), wrap(auth), wrap(async (req, res) => {
  if (!GOOGLE_MAPS_API_KEY) return res.status(503).json({ error: "Forslag fra Google Maps er ikke slått på: GOOGLE_MAPS_API_KEY mangler i Render." });
  const q = clean(req.query.q, 120);
  if (q.length < 2) return res.json({ suggestions: [] });
  let r;
  try { r = await fetch("https://places.googleapis.com/v1/places:autocomplete", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Goog-Api-Key": GOOGLE_MAPS_API_KEY },
    body: JSON.stringify({ input: q, languageCode: "no", regionCode: "no", locationBias: NORWAY_BIAS, sessionToken: clean(req.query.session, 64) || undefined }),
  }); } catch (e) { console.error("Places autocomplete network", e.message); return res.status(502).json({ error: "Får ikke kontakt med Google Maps akkurat nå." }); }
  if (!r.ok) {
    const body = await r.text();
    console.error("Places autocomplete", r.status, body.slice(0, 500));
    let reason = ""; try { const g = JSON.parse(body).error || {}; reason = [g.status, g.message].filter(Boolean).join(": "); } catch {}
    return res.status(502).json({ error: googleHint(r.status, reason), reason: reason.slice(0, 300) });
  }
  const j = await r.json();
  const suggestions = (j.suggestions || []).filter((s) => s.placePrediction).slice(0, 6).map((s) => {
    const p = s.placePrediction;
    return { placeId: p.placeId, name: p.structuredFormat?.mainText?.text || p.text?.text || "", detail: p.structuredFormat?.secondaryText?.text || "" };
  });
  res.json({ suggestions });
}));

app.get("/api/places/:id", throttle(200, 60 * 60e3), wrap(auth), wrap(async (req, res) => {
  if (!GOOGLE_MAPS_API_KEY) return res.status(503).json({ error: "Stedssøk er ikke slått på." });
  const id = clean(req.params.id, 300);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return res.status(400).json({ error: "Ugyldig sted." });
  const session = clean(req.query.session, 64);
  const r = await fetch(`https://places.googleapis.com/v1/places/${id}?languageCode=no${session ? "&sessionToken=" + encodeURIComponent(session) : ""}`, {
    headers: { "X-Goog-Api-Key": GOOGLE_MAPS_API_KEY, "X-Goog-FieldMask": "id,displayName,formattedAddress,shortFormattedAddress,googleMapsUri" },
  });
  if (!r.ok) { console.error("Places details", r.status, (await r.text()).slice(0, 300)); return res.status(502).json({ error: "Fant ikke stedet." }); }
  const p = await r.json();
  res.json({ placeId: p.id, name: p.displayName?.text || "", address: p.shortFormattedAddress || p.formattedAddress || "", mapsUrl: p.googleMapsUri || "" });
}));

// ---------- Faste hentetider (skole, SFO, barnehage) ----------
const PICKUP_KINDS = ["skole", "sfo", "barnehage", "annet"];
app.put("/api/pickups", wrap(auth), parentOnly, wrap(async (req, res) => {
  const list = Array.isArray(req.body.pickups) ? req.body.pickups.slice(0, 20) : null;
  if (!list) return res.status(400).json({ error: "Ugyldige hentetider." });
  const f = await pool.query(`select members from families where id = $1`, [req.user.family_id]);
  const ids = new Set((f.rows[0].members || []).map((m) => m.id));
  const out = [];
  for (const p of list) {
    const memberId = clean(String(p.memberId || ""), 40);
    if (!ids.has(memberId)) return res.status(400).json({ error: "Velg et barn for hver hentetid." });
    const times = {};
    for (let d = 1; d <= 7; d++) { const t = p.times && p.times[d]; if (typeof t === "string" && /^\d{2}:\d{2}$/.test(t)) times[d] = t; }
    if (!Object.keys(times).length) continue; // uten tider: hoppes over
    out.push({
      id: /^[a-z0-9]{4,20}$/.test(p.id || "") ? p.id : "k" + crypto.randomBytes(5).toString("hex"),
      memberId, kind: PICKUP_KINDS.includes(p.kind) ? p.kind : "skole", place: clean(p.place, 60), times,
    });
  }
  await pool.query(`update families set settings = jsonb_set(coalesce(settings, '{}'), '{pickups}', $2::jsonb) where id = $1`, [req.user.family_id, JSON.stringify(out)]);
  res.json({ ok: true, pickups: out });
}));

// ---------- Hjelpere (besteforeldre, naboer) uten konto ----------
app.put("/api/helpers", wrap(auth), parentOnly, wrap(async (req, res) => {
  const list = Array.isArray(req.body.helpers) ? req.body.helpers.slice(0, 20) : null;
  if (!list) return res.status(400).json({ error: "Ugyldig liste." });
  const out = [];
  for (const h of list) {
    const name = clean(h.name, 40);
    const phone = clean(String(h.phone || ""), 30).replace(/[\s-]/g, "");
    if (!name) continue;
    if (!/^\+?\d{8,15}$/.test(phone)) return res.status(400).json({ error: `Mobilnummeret til ${name} ser ikke riktig ut. Bruk 8 siffer, eller +47 og 8 siffer.` });
    out.push({ id: /^[a-z0-9]{4,20}$/.test(h.id || "") ? h.id : "h" + crypto.randomBytes(5).toString("hex"), name, phone });
  }
  await pool.query(`update families set settings = jsonb_set(coalesce(settings, '{}'), '{helpers}', $2::jsonb) where id = $1`, [req.user.family_id, JSON.stringify(out)]);
  res.json({ ok: true, helpers: out });
}));

const PICK_LABEL = { skole: "på skolen", sfo: "på SFO", barnehage: "i barnehagen", annet: "" };
const WEEKDAYS_NO = ["søndag", "mandag", "tirsdag", "onsdag", "torsdag", "fredag", "lørdag"];
const MONTHS_NO = ["januar", "februar", "mars", "april", "mai", "juni", "juli", "august", "september", "oktober", "november", "desember"];
function dayWords(date) {
  const today = oslo(new Date()).date, tomorrow = oslo(new Date(Date.now() + 864e5)).date;
  if (date === today) return "i dag";
  if (date === tomorrow) return "i morgen";
  const [y, m, d] = date.split("-").map(Number); const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${WEEKDAYS_NO[wd]} ${d}. ${MONTHS_NO[m - 1]}`;
}
// Bygger teksten serverside fra familiens egne data, så lenken bare viser det som trengs
async function helpTarget(familyId, targetId, date) {
  const f = await pool.query(`select members, settings from families where id = $1`, [familyId]);
  const members = f.rows[0].members || []; const settings = f.rows[0].settings || {};
  const nameOf = (id) => (members.find((m) => m.id === id) || {}).name || "";
  if (targetId.startsWith("p_")) {
    const p = (settings.pickups || []).find((x) => "p_" + x.id === targetId); if (!p) return null;
    const [y, m, d] = date.split("-").map(Number); const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay() || 7;
    const time = p.times && p.times[wd]; if (!time) return null;
    const where = p.place ? `${p.kind === "barnehage" ? "i" : "på"} ${p.place}` : PICK_LABEL[p.kind] || "";
    const who = nameOf(p.memberId) || "barnet";
    return { time, pickup: true, core: `${who}${where ? " " + where : ""} kl. ${time}`, what: `hente ${who}${where ? " " + where : ""} ${dayWords(date)} kl. ${time}`, verb: "henter" };
  }
  const e = await pool.query(`select data from events where family_id = $1 and id = $2`, [familyId, targetId]);
  if (!e.rows[0]) return null; const ev = e.rows[0].data;
  const who = (ev.who || []).map(nameOf).filter(Boolean).join(" og ");
  const time = ev.start || "";
  const core = `«${ev.title}»${who ? " for " + who : ""}${ev.place ? " (" + ev.place + ")" : ""}${time ? " kl. " + time : ""}`;
  return { time, pickup: false, core, what: `hjelpe med «${ev.title}»${who ? " for " + who : ""}${ev.place ? " (" + ev.place + ")" : ""} ${dayWords(date)}${time ? " kl. " + time : ""}`, verb: "tar den" };
}

app.post("/api/help", throttle(60, 60 * 60e3), wrap(auth), parentOnly, wrap(async (req, res) => {
  const date = clean(req.body.date, 10);
  const targetIds = [...new Set((Array.isArray(req.body.targetIds) ? req.body.targetIds : [req.body.targetId]).map((x) => clean(String(x || ""), 60)).filter(Boolean))].slice(0, 8);
  const helperIds = Array.isArray(req.body.helperIds) ? req.body.helperIds.map((x) => clean(String(x), 40)) : [];
  if (!targetIds.length || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "Velg minst én henting eller avtale." });
  const targetId = targetIds[0];
  const f = await pool.query(`select settings from families where id = $1`, [req.user.family_id]);
  const helpers = ((f.rows[0].settings || {}).helpers || []).filter((h) => helperIds.includes(h.id));
  if (!helpers.length) return res.status(400).json({ error: "Velg minst én hjelper." });
  const parts = [];
  for (const id of targetIds) { const x = await helpTarget(req.user.family_id, id, date); if (!x) return res.status(404).json({ error: "Fant ikke en av hentetidene eller avtalene." }); parts.push(x); }
  parts.sort((a, b) => (a.time || "99").localeCompare(b.time || "99"));
  // Én tekst for alt: «hente Leah på SFO kl. 15:00 og Oskar i barnehagen kl. 16:45 i dag»
  const join = (l) => (l.length < 2 ? l.join("") : l.slice(0, -1).join(", ") + " og " + l[l.length - 1]);
  const pick = parts.filter((x) => x.pickup), other = parts.filter((x) => !x.pickup);
  const phrases = [];
  if (pick.length) phrases.push("hente " + join(pick.map((x) => x.core)));
  if (other.length) phrases.push("hjelpe med " + join(other.map((x) => x.core)));
  const t = parts.length === 1 ? parts[0] : { time: parts.map((x) => x.time).filter(Boolean).sort().pop() || "", what: join(phrases) + " " + dayWords(date) };
  // Lukk tidligere åpne forespørsler for de samme hentingene/avtalene
  await pool.query(
    `update help_requests set status = 'closed' where family_id = $1 and date = $2 and status = 'open'
       and (target_id = any($3::text[]) or exists (select 1 from jsonb_array_elements_text(coalesce(targets, '[]')) x where x = any($3::text[])))`,
    [req.user.family_id, date, targetIds]);
  const exp = `(($3::text || ' ' || $4::text)::timestamp at time zone 'Europe/Oslo') + interval '2 hours'`; // uten tid: gjelder ut dagen
  const r = await pool.query(
    `insert into help_requests (family_id, target_id, date, what, created_by, expires_at, targets) values ($1, $2, $3, $5, $6, ${exp}, $7) returning id, expires_at`,
    [req.user.family_id, targetId, date, t.time || "21:59", t.what, req.user.id, JSON.stringify(targetIds)]
  );
  if (new Date(r.rows[0].expires_at) < new Date()) { await pool.query(`delete from help_requests where id = $1`, [r.rows[0].id]); return res.status(400).json({ error: "Tidspunktet har allerede vært." }); }
  const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get("host")}`;
  const first = String(req.user.name).split(/\s+/)[0];
  const links = [];
  for (const h of helpers) {
    const tok = crypto.randomBytes(12).toString("base64url");
    await pool.query(`insert into help_links (token_hash, request_id, helper_id, helper_name) values ($1, $2, $3, $4)`, [sha(tok), r.rows[0].id, h.id, h.name]);
    const url = `${base}/h/${tok}`;
    links.push({ helperId: h.id, name: h.name, phone: h.phone, url, text: `Hei ${h.name.split(/\s+/)[0]}! Kan du ${t.what}? Svar her: ${url}\nHilsen ${first}` });
  }
  res.json({ id: r.rows[0].id, what: t.what, links });
}));

app.get("/api/help", wrap(auth), wrap(async (req, res) => {
  const r = await pool.query(
    `select r.id, r.target_id, r.targets, r.date, r.what, r.status, r.accepted_helper, r.accepted_name, r.accepted_at, r.created_at, r.expires_at,
       coalesce(json_agg(json_build_object('helperId', l.helper_id, 'name', l.helper_name, 'answer', l.answer)) filter (where l.helper_id is not null), '[]') as asked
     from help_requests r left join help_links l on l.request_id = r.id
     where r.family_id = $1 and r.status <> 'closed' and r.date >= to_char(now() - interval '2 days', 'YYYY-MM-DD')
     group by r.id order by r.created_at`,
    [req.user.family_id]
  );
  res.json({ requests: r.rows.map((x) => ({ id: x.id, targetId: x.target_id, targets: x.targets || [x.target_id], date: x.date, what: x.what, status: x.status, acceptedName: x.accepted_name, acceptedAt: x.accepted_at, createdAt: x.created_at, expiresAt: x.expires_at, asked: x.asked })) });
}));

app.delete("/api/help/:id", wrap(auth), parentOnly, wrap(async (req, res) => {
  await pool.query(`update help_requests set status = 'closed' where id::text = $1 and family_id = $2`, [clean(req.params.id, 40), req.user.family_id]);
  res.json({ ok: true });
}));

// Offentlig: besteforeldre svarer via lenken (ingen innlogging). Viser bare den ene forespørselen.
async function linkInfo(tok) {
  const r = await pool.query(
    `select l.token_hash, l.helper_id, l.helper_name, l.answer, r.id, r.what, r.status, r.accepted_helper, r.accepted_name, r.expires_at, r.family_id, r.target_id, r.targets, r.date, u.name as asker
       from help_links l join help_requests r on r.id = l.request_id left join users u on u.id = r.created_by
      where l.token_hash = $1`, [sha(tok)]);
  return r.rows[0] || null;
}
function occursOnDate(e, ds) {
  if (!e.date) return false;
  if (e.date === ds) return true;
  if (!e.repeat || ds < e.date) return false;
  const diff = Math.round((Date.parse(ds + "T12:00:00Z") - Date.parse(e.date + "T12:00:00Z")) / 864e5);
  return e.repeat === "weekly" ? diff % 7 === 0 : e.repeat === "biweekly" ? diff % 14 === 0 : false;
}
// Dagsplan for barnet hjelperen henter: bare det barnets avtaler, hentinger og beskjeder den dagen
async function helperDayPlan(x) {
  const f = await pool.query(`select members, settings from families where id = $1`, [x.family_id]);
  const members = f.rows[0].members || []; const st = f.rows[0].settings || {};
  const nameOf = (id) => (members.find((m) => m.id === id) || {}).name || "";
  const targets = x.targets || [x.target_id];
  const kidSet = new Set(); const froms = [];
  for (const tid of targets) {
    if (tid.startsWith("p_")) {
      const p = (st.pickups || []).find((q) => "p_" + q.id === tid); if (p) kidSet.add(p.memberId);
      const [y, m, d] = x.date.split("-").map(Number); const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay() || 7;
      if (p && p.times && p.times[wd]) froms.push(p.times[wd]);
    } else {
      const e = await pool.query(`select data from events where family_id = $1 and id = $2`, [x.family_id, tid]);
      if (e.rows[0]) { (e.rows[0].data.who || []).forEach((w) => kidSet.add(w)); if (e.rows[0].data.start) froms.push(e.rows[0].data.start); }
    }
  }
  const kids = [...kidSet]; const from = froms.sort()[0] || "";
  if (!kids.length) return null;
  const evs = await pool.query(`select id, data from events where family_id = $1`, [x.family_id]);
  const sk = await pool.query(`select target_id from skips where family_id = $1 and date = $2`, [x.family_id, x.date]);
  const skipped = new Set(sk.rows.map((r) => r.target_id));
  const conf = await pool.query(`select c.event_id, u.name from confirmations c join users u on u.id = c.user_id where c.family_id = $1 and c.date = $2`, [x.family_id, x.date]);
  const confBy = Object.fromEntries(conf.rows.map((r) => [r.event_id, String(r.name).split(/\s+/)[0]]));
  const items = [];
  for (const r of evs.rows) {
    const e = r.data;
    if (skipped.has(r.id) || !occursOnDate(e, x.date) || !(e.who || []).some((w) => kids.includes(w))) continue;
    const mapsUrl = e.mapsUrl || (e.place ? "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent([e.place, e.address].filter(Boolean).join(", ")) : "");
    items.push({ kind: "event", start: e.start || "", end: e.end || "", title: e.title, place: e.place || "", address: e.address || "", mapsUrl, note: e.note || "",
      who: (e.who || []).map(nameOf).filter(Boolean).join(", "), by: targets.includes(r.id) ? "deg" : confBy[r.id] || "", self: targets.includes(r.id) });
  }
  const [y, m, d] = x.date.split("-").map(Number); const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay() || 7;
  for (const p of st.pickups || []) {
    if (!kids.includes(p.memberId) || !(p.times && p.times[wd]) || skipped.has("p_" + p.id)) continue;
    const label = { skole: "Skolen slutter", sfo: "SFO stenger", barnehage: "Barnehagen stenger", annet: "Henting" }[p.kind] || "Henting";
    items.push({ kind: "pickup", start: p.times[wd], end: "", title: label, place: p.place || "",
      mapsUrl: p.place ? "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(p.place) : "", who: nameOf(p.memberId),
      by: targets.includes("p_" + p.id) ? "deg" : confBy["p_" + p.id] || "", self: targets.includes("p_" + p.id) });
  }
  const n = await pool.query(`select data from notes where family_id = $1 and data->>'date' = $2`, [x.family_id, x.date]);
  const notes = n.rows.map((r) => r.data).filter((d0) => kids.includes(d0.who)).map((d0) => ({ from: nameOf(d0.who), text: d0.text }));
  items.sort((a, b) => (a.start || "00:00").localeCompare(b.start || "00:00"));
  return { names: kids.map(nameOf).filter(Boolean).join(" og "), from, items, notes };
}
function publicView(x) {
  // Den som har sagt ja, ser forespørselen og dagsplanen ut dagen
  const mine = x.status === "accepted" && x.accepted_helper === x.helper_id;
  const expired = mine ? oslo(new Date()).date > x.date : new Date(x.expires_at) < new Date();
  return {
    helperName: x.helper_name.split(/\s+/)[0], asker: String(x.asker || "Familien").split(/\s+/)[0], what: x.what,
    status: x.status === "accepted" ? (mine ? (expired ? "expired" : "you") : "taken") : x.status === "closed" ? "closed" : expired ? "expired" : "open",
    takenBy: x.status === "accepted" && x.accepted_helper !== x.helper_id ? String(x.accepted_name || "").split(/\s+/)[0] : "",
    myAnswer: x.answer,
  };
}
async function publicWithPlan(x) {
  const v = publicView(x);
  if (v.status === "you") v.plan = await helperDayPlan(x);
  return v;
}
app.get("/api/public/help/:token", throttle(60, 15 * 60e3), wrap(async (req, res) => {
  const x = await linkInfo(clean(req.params.token, 60));
  if (!x) return res.status(404).json({ error: "Lenken finnes ikke." });
  res.json(await publicWithPlan(x));
}));
app.post("/api/public/help/:token", throttle(20, 15 * 60e3), wrap(async (req, res) => {
  const tok = clean(req.params.token, 60);
  const x = await linkInfo(tok);
  if (!x) return res.status(404).json({ error: "Lenken finnes ikke." });
  const v = publicView(x);
  if (v.status === "expired" || v.status === "closed") return res.json(v);
  const answer = req.body.answer === "yes" ? "yes" : "no";
  if (answer === "yes") {
    const up = await pool.query(
      `update help_requests set status = 'accepted', accepted_helper = $2, accepted_name = $3, accepted_at = now() where id = $1 and status = 'open' and expires_at > now() returning id`,
      [x.id, x.helper_id, x.helper_name]
    );
    await pool.query(`update help_links set answer = $2, answered_at = now() where token_hash = $1`, [sha(tok), up.rows[0] ? "yes" : "late"]);
  } else {
    if (v.status === "you") await pool.query(`update help_requests set status = 'open', accepted_helper = null, accepted_name = null, accepted_at = null where id = $1`, [x.id]);
    await pool.query(`update help_links set answer = 'no', answered_at = now() where token_hash = $1`, [sha(tok)]);
  }
  res.json(await publicWithPlan(await linkInfo(tok)));
}));

// ---------- Ukesoppgaver ----------
// Uke-nøkkel «2026-W46» (ISO-uke, norsk tid)
function weekKeyOf(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d)); const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return t.getUTCFullYear() + "-W" + String(Math.ceil(((t - y0) / 864e5 + 1) / 7)).padStart(2, "0");
}
const currentWeek = () => weekKeyOf(oslo(new Date()).date);
const validWeek = (w) => /^\d{4}-W\d{2}$/.test(w || "");
const weekLE = (a, b) => a <= b; // «2026-W09» sorterer riktig som tekst
const CHORE_DEFAULTS = { maxOpenClaims: 2, claimHours: 24, allowance: {} };
async function choreSettings(familyId) {
  const r = await pool.query(`select settings from families where id = $1`, [familyId]);
  const st = (r.rows[0] && r.rows[0].settings && r.rows[0].settings.chores) || {};
  return { ...CHORE_DEFAULTS, ...st, allowance: st.allowance || {} };
}
function cleanChore(b, existing) {
  const o = {
    title: clean(b.title, 80),
    amount: Math.max(0, Math.min(10000, parseInt(b.amount, 10) || 0)),
    kind: b.kind === "pool" ? "pool" : "fixed",
    assignee: clean(String(b.assignee || ""), 40),
    repeat: b.repeat === "once" ? "once" : "weekly",
    photo: b.photo !== false,
    times: Math.max(1, Math.min(7, parseInt(b.times, 10) || 1)), // antall ganger per uke; beløpet gjelder hele uken
    note: clean(b.note, 200),
    fromWeek: validWeek(b.fromWeek) ? b.fromWeek : (existing && existing.fromWeek) || currentWeek(),
    archivedAfter: existing && existing.archivedAfter ? existing.archivedAfter : null,
    created: (existing && existing.created) || Date.now(),
  };
  if (o.kind === "pool") o.assignee = "";
  return o;
}
function choreActive(c, week) {
  if (c.repeat === "once") return c.fromWeek === week;
  if (!weekLE(c.fromWeek, week)) return false;
  if (c.archivedAfter && week > c.archivedAfter) return false;
  return true;
}
async function releaseExpiredClaims(familyId, hours) {
  await pool.query(
    `delete from chore_runs where family_id = $1 and status = 'claimed' and claimed_at < now() - ($2 || ' hours')::interval`,
    [familyId, String(hours)]
  );
}

app.get("/api/chores", wrap(auth), wrap(async (req, res) => {
  const week = validWeek(req.query.week) ? req.query.week : currentWeek();
  const settings = await choreSettings(req.user.family_id);
  await releaseExpiredClaims(req.user.family_id, settings.claimHours);
  const ch = await pool.query(`select id, data from chores where family_id = $1`, [req.user.family_id]);
  const chores = ch.rows.map((r) => ({ id: r.id, ...r.data })).filter((c) => choreActive(c, week));
  const runs = await pool.query(
    `select chore_id, n, member_id, status, claimed_at, done_at, photo_id, reviewed_at, comment from chore_runs where family_id = $1 and week = $2`,
    [req.user.family_id, week]
  );
  const pay = await pool.query(`select member_id, amount, paid_at from payouts where family_id = $1 and week = $2`, [req.user.family_id, week]);
  res.json({
    week, currentWeek: currentWeek(), settings,
    chores: chores.sort((a, b) => (a.created || 0) - (b.created || 0)),
    runs: runs.rows.map((r) => ({ choreId: r.chore_id, n: r.n, memberId: r.member_id, status: r.status, claimedAt: r.claimed_at, doneAt: r.done_at, photoId: r.photo_id, reviewedAt: r.reviewed_at, comment: r.comment,
      expiresAt: r.status === "claimed" && r.claimed_at ? new Date(new Date(r.claimed_at).getTime() + settings.claimHours * 3600e3) : null })),
    payouts: pay.rows.map((p) => ({ memberId: p.member_id, amount: p.amount, paidAt: p.paid_at })),
  });
}));

app.put("/api/chores/:id", wrap(auth), parentOnly, wrap(async (req, res) => {
  const id = clean(req.params.id, 60);
  const ex = await pool.query(`select data from chores where family_id = $1 and id = $2`, [req.user.family_id, id]);
  const data = cleanChore(req.body || {}, ex.rows[0] && ex.rows[0].data);
  if (!id || !data.title) return res.status(400).json({ error: "Oppgaven må ha et navn." });
  if (data.kind === "fixed" && !data.assignee) return res.status(400).json({ error: "Velg hvem den faste oppgaven gjelder." });
  await pool.query(
    `insert into chores (id, family_id, data, updated_at) values ($1, $2, $3, now())
     on conflict (family_id, id) do update set data = excluded.data, updated_at = now()`,
    [id, req.user.family_id, JSON.stringify(data)]
  );
  res.json({ ok: true });
}));

// Slett: avsluttes etter forrige uke, så tidligere uker og oppgjør beholdes
app.delete("/api/chores/:id", wrap(auth), parentOnly, wrap(async (req, res) => {
  const id = clean(req.params.id, 60);
  const ex = await pool.query(`select data from chores where family_id = $1 and id = $2`, [req.user.family_id, id]);
  if (!ex.rows[0]) return res.json({ ok: true });
  const cw = currentWeek(); const d = ex.rows[0].data;
  const used = await pool.query(`select 1 from chore_runs where family_id = $1 and chore_id = $2 limit 1`, [req.user.family_id, id]);
  if (!used.rows[0] || d.fromWeek >= cw) {
    await pool.query(`delete from chores where family_id = $1 and id = $2`, [req.user.family_id, id]);
    await pool.query(`delete from chore_runs where family_id = $1 and chore_id = $2 and week >= $3`, [req.user.family_id, id, cw]);
  } else {
    const prev = weekKeyOf(new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10));
    d.archivedAfter = prev; if (d.repeat === "once") d.archivedAfter = d.fromWeek;
    await pool.query(`update chores set data = $3 where family_id = $1 and id = $2`, [req.user.family_id, id, JSON.stringify(d)]);
    await pool.query(`delete from chore_runs where family_id = $1 and chore_id = $2 and week >= $3 and status <> 'approved'`, [req.user.family_id, id, cw]);
  }
  res.json({ ok: true });
}));

// :id kan være «oppgave~n» for gang nummer n av en oppgave som gjøres flere ganger i uken
async function loadChore(req, res) {
  const [id0, n0] = clean(req.params.id, 60).split("~");
  const id = id0, nRaw = parseInt(n0 || "1", 10);
  const week = validWeek(req.body && req.body.week) ? req.body.week : currentWeek();
  const ex = await pool.query(`select data from chores where family_id = $1 and id = $2`, [req.user.family_id, id]);
  if (!ex.rows[0] || !choreActive(ex.rows[0].data, week)) { res.status(404).json({ error: "Fant ikke oppgaven denne uken." }); return null; }
  const times = ex.rows[0].data.times || 1;
  if (!(nRaw >= 1 && nRaw <= times)) { res.status(404).json({ error: "Fant ikke oppgaven denne uken." }); return null; }
  const n = nRaw; // heltall 1–7, trygt å bruke i spørringene under
  const run = await pool.query(`select * from chore_runs where family_id = $1 and chore_id = $2 and week = $3 and n = $4`, [req.user.family_id, id, week, n]);
  return { id, n, week, chore: ex.rows[0].data, run: run.rows[0] || null };
}
async function memberOk(familyId, memberId) {
  const f = await pool.query(`select members from families where id = $1`, [familyId]);
  return (f.rows[0].members || []).some((m) => m.id === memberId);
}
// Barn handler alltid som seg selv. Foreldre (f.eks. på tavla) kan velge barn.
function actingMember(req) {
  if (req.user.kind === "child") return req.user.member_id;
  return clean(String((req.body && req.body.memberId) || ""), 40) || req.user.member_id;
}

app.post("/api/chores/:id/claim", wrap(auth), wrap(async (req, res) => {
  const c = await loadChore(req, res); if (!c) return;
  if (c.chore.kind !== "pool") return res.status(400).json({ error: "Bare oppgaver i børsen kan reserveres." });
  const mid = actingMember(req);
  if (!mid || !(await memberOk(req.user.family_id, mid))) return res.status(400).json({ error: "Velg hvem som tar oppgaven." });
  const st = await choreSettings(req.user.family_id);
  await releaseExpiredClaims(req.user.family_id, st.claimHours);
  if (c.run) return res.status(409).json({ error: c.run.member_id === mid ? "Du har allerede denne." : "Noen andre var først." });
  const open = await pool.query(`select count(*)::int n from chore_runs where family_id = $1 and member_id = $2 and status = 'claimed'`, [req.user.family_id, mid]);
  if (open.rows[0].n >= st.maxOpenClaims) return res.status(409).json({ error: `Gjør ferdig det du har tatt først (maks ${st.maxOpenClaims} om gangen).` });
  try {
    await pool.query(`insert into chore_runs (family_id, chore_id, week, n, member_id, status, claimed_at) values ($1, $2, $3, ${c.n}, $4, 'claimed', now())`, [req.user.family_id, c.id, c.week, mid]);
  } catch { return res.status(409).json({ error: "Noen andre var først." }); }
  res.json({ ok: true });
}));

app.post("/api/chores/:id/release", wrap(auth), wrap(async (req, res) => {
  const c = await loadChore(req, res); if (!c) return;
  if (!c.run || c.run.status !== "claimed") return res.json({ ok: true });
  if (req.user.kind === "child" && c.run.member_id !== req.user.member_id) return res.status(403).json({ error: "Det er ikke din oppgave." });
  await pool.query(`delete from chore_runs where family_id = $1 and chore_id = $2 and week = $3 and n = ${c.n}`, [req.user.family_id, c.id, c.week]);
  res.json({ ok: true });
}));

app.post("/api/chores/:id/done", wrap(auth), wrap(async (req, res) => {
  const c = await loadChore(req, res); if (!c) return;
  let mid = actingMember(req);
  if (c.chore.kind === "fixed") {
    if (req.user.kind === "child" && c.chore.assignee !== req.user.member_id) return res.status(403).json({ error: "Dette er ikke din oppgave." });
    mid = c.chore.assignee;
  } else if (c.run && c.run.member_id !== mid) {
    if (req.user.kind === "child") return res.status(409).json({ error: "Noen andre har tatt denne." });
    mid = c.run.member_id;
  }
  if (c.run && (c.run.status === "pending" || c.run.status === "approved")) return res.status(409).json({ error: c.run.status === "approved" ? "Oppgaven er allerede godkjent." : "Oppgaven venter allerede på godkjenning." });
  let photoId = null;
  const img = req.body && req.body.photo;
  if (typeof img === "string" && img.length) {
    if (img.length > 3_000_000) return res.status(400).json({ error: "Bildet er for stort." });
    const buf = Buffer.from(img, "base64");
    if (buf[0] !== 0xff || buf[1] !== 0xd8) return res.status(400).json({ error: "Bildet må være JPEG." });
    const ph = await pool.query(`insert into photos (family_id, data) values ($1, $2) returning id`, [req.user.family_id, buf]);
    photoId = ph.rows[0].id;
  } else if (c.chore.photo && req.user.kind === "child") {
    return res.status(400).json({ error: "Ta et bilde som viser at oppgaven er gjort." });
  }
  // En forelder som melder oppgaven ferdig, godkjenner den samtidig (bilde er valgfritt)
  const direct = req.user.kind !== "child" && !!(req.body && req.body.approve);
  if (!mid) return res.status(400).json({ error: "Velg hvem som gjorde oppgaven." });
  if (c.run && c.run.photo_id) await pool.query(`delete from photos where id = $1`, [c.run.photo_id]);
  await pool.query(
    `insert into chore_runs (family_id, chore_id, week, n, member_id, status, claimed_at, done_at, photo_id)
     values ($1, $2, $3, ${c.n}, $4, $6, now(), now(), $5)
     on conflict (family_id, chore_id, week, n) do update set member_id = excluded.member_id, status = excluded.status, done_at = now(), photo_id = excluded.photo_id, comment = null, reviewed_at = null, reviewed_by = null, direct = false`,
    [req.user.family_id, c.id, c.week, mid, photoId, direct ? "approved" : "pending"]
  );
  if (direct) await pool.query(`update chore_runs set reviewed_by = $4, reviewed_at = now(), direct = true where family_id = $1 and chore_id = $2 and week = $3 and n = ${c.n}`, [req.user.family_id, c.id, c.week, req.user.id]);
  res.json({ ok: true });
}));

app.post("/api/chores/:id/review", wrap(auth), parentOnly, wrap(async (req, res) => {
  const c = await loadChore(req, res); if (!c) return;
  if (!c.run || c.run.status === "claimed") return res.status(400).json({ error: "Oppgaven er ikke meldt ferdig." });
  const approve = !!req.body.approve;
  await pool.query(
    `update chore_runs set status = $4, reviewed_by = $5, reviewed_at = now(), comment = $6 where family_id = $1 and chore_id = $2 and week = $3 and n = ${c.n}`,
    [req.user.family_id, c.id, c.week, approve ? "approved" : "rejected", req.user.id, clean(req.body.comment, 200) || null]
  );
  res.json({ ok: true });
}));

// Angre en godkjenning: oppgaven går tilbake dit den var (til godkjenning, eller åpen igjen
// hvis en forelder godkjente den direkte). Ikke mulig når ukelønnen er markert som utbetalt.
app.post("/api/chores/:id/unapprove", wrap(auth), parentOnly, wrap(async (req, res) => {
  const c = await loadChore(req, res); if (!c) return;
  if (!c.run || c.run.status !== "approved") return res.status(400).json({ error: "Oppgaven er ikke godkjent." });
  const paid = await pool.query(`select 1 from payouts where family_id = $1 and member_id = $2 and week = $3`, [req.user.family_id, c.run.member_id, c.week]);
  if (paid.rows[0]) return res.status(409).json({ error: "Ukelønnen er allerede markert som utbetalt. Angre utbetalingen først." });
  if (c.run.direct) {
    if (c.run.photo_id) await pool.query(`delete from photos where id = $1`, [c.run.photo_id]);
    if (c.chore.kind === "pool") await pool.query(`update chore_runs set status = 'claimed', done_at = null, reviewed_at = null, reviewed_by = null, direct = false, photo_id = null, claimed_at = now() where family_id = $1 and chore_id = $2 and week = $3 and n = ${c.n}`, [req.user.family_id, c.id, c.week]);
    else await pool.query(`delete from chore_runs where family_id = $1 and chore_id = $2 and week = $3 and n = ${c.n}`, [req.user.family_id, c.id, c.week]);
  } else {
    await pool.query(`update chore_runs set status = 'pending', reviewed_at = null, reviewed_by = null where family_id = $1 and chore_id = $2 and week = $3 and n = ${c.n}`, [req.user.family_id, c.id, c.week]);
  }
  res.json({ ok: true });
}));

app.get("/api/photos/:id", wrap(auth), wrap(async (req, res) => {
  const id = clean(req.params.id, 40);
  if (!/^[0-9a-f-]{36}$/.test(id)) return res.status(404).end();
  const r = await pool.query(`select data from photos where id = $1 and family_id = $2`, [id, req.user.family_id]);
  if (!r.rows[0]) return res.status(404).end();
  res.setHeader("Content-Type", "image/jpeg");
  res.setHeader("Cache-Control", "private, max-age=86400");
  res.send(r.rows[0].data);
}));

app.put("/api/chore-settings", wrap(auth), parentOnly, wrap(async (req, res) => {
  const b = req.body || {};
  const allowance = {};
  for (const [k, v] of Object.entries(b.allowance || {})) {
    const amount = Math.max(0, Math.min(10000, parseInt(v && v.amount, 10) || 0));
    if (amount) allowance[clean(k, 40)] = { amount, mode: v.mode === "share" ? "share" : "all" };
  }
  const st = {
    maxOpenClaims: Math.max(1, Math.min(10, parseInt(b.maxOpenClaims, 10) || 2)),
    claimHours: Math.max(1, Math.min(168, parseInt(b.claimHours, 10) || 24)),
    allowance,
  };
  await pool.query(`update families set settings = jsonb_set(coalesce(settings, '{}'), '{chores}', $2::jsonb) where id = $1`, [req.user.family_id, JSON.stringify(st)]);
  res.json({ ok: true, settings: st });
}));

app.post("/api/payouts", wrap(auth), parentOnly, wrap(async (req, res) => {
  const week = validWeek(req.body.week) ? req.body.week : null;
  const mid = clean(String(req.body.memberId || ""), 40);
  if (!week || !mid) return res.status(400).json({ error: "Ugyldig utbetaling." });
  if (req.body.paid === false) {
    await pool.query(`delete from payouts where family_id = $1 and member_id = $2 and week = $3`, [req.user.family_id, mid, week]);
  } else {
    const amount = Math.max(0, Math.min(100000, parseInt(req.body.amount, 10) || 0));
    await pool.query(
      `insert into payouts (family_id, member_id, week, amount, paid_by) values ($1, $2, $3, $4, $5)
       on conflict (family_id, member_id, week) do update set amount = excluded.amount, paid_by = excluded.paid_by, paid_at = now()`,
      [req.user.family_id, mid, week, amount, req.user.id]
    );
  }
  res.json({ ok: true });
}));

// ---------- Kalenderabonnement (iCal/ICS), f.eks. Spond via Google- eller iCloud-kalender ----------
const FEED_PAST_DAYS = 14, FEED_FUTURE_DAYS = 120, FEED_MAX_EVENTS = 1500;
const osloFmt = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
function oslo(d) { const s = osloFmt.format(d).replace(",", ""); return { date: s.slice(0, 10), time: s.slice(11, 16) }; }
function ymd(d) { return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }

function normalizeFeedUrl(u) {
  u = clean(u, 1000).replace(/^webcals?:\/\//i, "https://");
  let url; try { url = new URL(u); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  return url.toString();
}
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const l = ip.toLowerCase();
  return l === "::1" || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80") || l.startsWith("::ffff:127.") || l.startsWith("::ffff:10.") || l.startsWith("::ffff:192.168.");
}
async function fetchIcs(urlStr) {
  const url = new URL(urlStr);
  if (!process.env.ALLOW_PRIVATE_FEEDS) {
    const addrs = await dns.lookup(url.hostname, { all: true }).catch(() => []);
    if (!addrs.length) throw new Error("Fant ikke adressen. Sjekk lenken.");
    if (addrs.some((a) => privateIp(a.address))) throw new Error("Lenken peker til en intern adresse og kan ikke brukes.");
  }
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(urlStr, { signal: ctl.signal, redirect: "follow", headers: { "User-Agent": "Tumli/0.1 (kalenderabonnement; +https://tumli.app)", Accept: "text/calendar,*/*" } });
    if (!r.ok) throw new Error(r.status === 404 ? "Kalenderen finnes ikke (404). Sjekk lenken." : r.status === 401 || r.status === 403 ? "Kalenderen er ikke delt (ingen tilgang). Bruk den hemmelige/offentlige iCal-lenken." : `Kalenderen svarte med feil ${r.status}.`);
    const text = await r.text();
    if (text.length > 8e6) throw new Error("Kalenderen er for stor.");
    if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error("Lenken er ikke en iCal-kalender. Bruk lenken som slutter på .ics.");
    return text;
  } catch (e) {
    if (e.name === "AbortError") throw new Error("Kalenderen svarte ikke i tide.");
    if (e.message === "fetch failed" || e.cause) throw new Error("Får ikke kontakt med kalenderen. Sjekk at lenken er riktig og delt.");
    throw e;
  } finally { clearTimeout(t); }
}
function feedEventsFromIcs(text) {
  const data = ical.sync.parseICS(text);
  const from = new Date(Date.now() - FEED_PAST_DAYS * 864e5), to = new Date(Date.now() + FEED_FUTURE_DAYS * 864e5);
  const out = [];
  const push = (ev, start, end) => {
    if (out.length >= FEED_MAX_EVENTS || !start) return;
    const allDay = ev.datetype === "date" || (start && ev.start && ev.start.dateOnly);
    let date, st = "", en = "";
    if (allDay) { date = ymd(start); }
    else { const s = oslo(start); date = s.date; st = s.time; if (end) { const e = oslo(end); if (e.date === s.date) en = e.time; } }
    const title = typeof ev.summary === "string" ? ev.summary : (ev.summary && ev.summary.val) || "";
    const place = typeof ev.location === "string" ? ev.location : (ev.location && ev.location.val) || "";
    const desc = typeof ev.description === "string" ? ev.description : (ev.description && ev.description.val) || "";
    out.push({ uid: String(ev.uid || title) + "|" + date + st, title: clean(title, 120) || "Avtale", date, start: st, end: en, place: clean(place, 200), note: clean(desc.replace(/\s+/g, " "), 300) });
  };
  for (const k of Object.keys(data)) {
    const ev = data[k];
    if (!ev || ev.type !== "VEVENT" || !ev.start) continue;
    if (ev.status && String(ev.status).toUpperCase() === "CANCELLED") continue;
    const dur = ev.end ? ev.end - ev.start : 0;
    if (ev.rrule) {
      let occ = [];
      try { occ = ev.rrule.between(from, to, true); } catch { occ = []; }
      for (const o of occ) {
        const key = o.toISOString().slice(0, 10);
        if (ev.exdate && (ev.exdate[key] || Object.values(ev.exdate).some((x) => x && x.getTime && x.getTime() === o.getTime()))) continue;
        const ov = ev.recurrences && ev.recurrences[key];
        if (ov) { if (ov.start && ov.start >= from && ov.start <= to) push(ov, ov.start, ov.end); continue; }
        push(ev, o, dur ? new Date(o.getTime() + dur) : null);
      }
    } else if (ev.start >= from && ev.start <= to) {
      push(ev, ev.start, ev.end);
    }
  }
  return out;
}
async function syncFeed(feed) {
  try {
    const evs = feed.kind === "gcal" ? await gcalEvents(feed) : feedEventsFromIcs(await fetchIcs(feed.url));
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(`delete from events where family_id = $1 and data->>'source' = $2`, [feed.family_id, feed.id]);
      for (const e of evs) {
        const id = "f_" + sha(feed.id + e.uid).slice(0, 24);
        const data = { title: e.title, date: e.date, start: e.start, end: e.end, who: feed.who || [], place: e.place, note: e.note, remind: "", repeat: "", source: feed.id, sourceName: feed.name, created: 0 };
        await client.query(`insert into events (id, family_id, data, updated_at) values ($1, $2, $3, now()) on conflict (family_id, id) do update set data = excluded.data, updated_at = now()`, [id, feed.family_id, JSON.stringify(data)]);
      }
      await client.query(`update feeds set last_sync = now(), last_error = null, event_count = $2 where id = $1`, [feed.id, evs.length]);
      await client.query("commit");
    } catch (e) { await client.query("rollback").catch(() => {}); throw e; } finally { client.release(); }
    return { ok: true, count: evs.length };
  } catch (e) {
    const msg = e && e.message ? e.message.slice(0, 300) : "Ukjent feil";
    await pool.query(`update feeds set last_sync = now(), last_error = $2 where id = $1`, [feed.id, msg]).catch(() => {});
    return { ok: false, error: msg };
  }
}
const feedRow = (f) => ({ id: f.id, name: f.name, who: f.who, kind: f.kind || "ics", host: f.kind === "gcal" ? "Google Kalender" : (() => { try { return new URL(f.url).hostname; } catch { return ""; } })(), lastSync: f.last_sync, error: f.last_error, count: f.event_count });

// ---------- Google Kalender (lesetilgang) ----------
// Krever GOOGLE_CLIENT_ID/SECRET og Google Calendar API påslått i samme Google Cloud-prosjekt.
// Redirect-URI: <PUBLIC_URL>/auth/gcal/callback. Refresh-token krypteres med AES-256-GCM.
const GCAL_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const tokenKey = () => crypto.createHash("sha256").update(process.env.TOKEN_KEY || G_SECRET || "tumli-lokal").digest();
function encTok(t) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", tokenKey(), iv); const enc = Buffer.concat([c.update(t, "utf8"), c.final()]); return [iv, c.getAuthTag(), enc].map((b) => b.toString("base64url")).join("."); }
function decTok(s) { const [iv, tag, enc] = String(s).split(".").map((x) => Buffer.from(x, "base64url")); const d = crypto.createDecipheriv("aes-256-gcm", tokenKey(), iv); d.setAuthTag(tag); return Buffer.concat([d.update(enc), d.final()]).toString("utf8"); }
const accessCache = new Map(); // token_id -> { token, exp }
async function gAccess(tokenId) {
  const c = accessCache.get(tokenId); if (c && c.exp > Date.now() + 60e3) return c.token;
  const { rows } = await pool.query(`select refresh_enc from google_tokens where id = $1`, [tokenId]);
  if (!rows[0]) throw new Error("Google-koblingen finnes ikke lenger. Koble til på nytt.");
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: G_ID, client_secret: G_SECRET, refresh_token: decTok(rows[0].refresh_enc), grant_type: "refresh_token" }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(j.error === "invalid_grant" ? "Tilgangen til Google Kalender er trukket tilbake. Koble til på nytt." : "Får ikke kontakt med Google Kalender.");
  accessCache.set(tokenId, { token: j.access_token, exp: Date.now() + (j.expires_in || 3000) * 1000 });
  return j.access_token;
}
async function gGet(tokenId, path, params) {
  const r = await fetch("https://www.googleapis.com/calendar/v3/" + path + (params ? "?" + new URLSearchParams(params) : ""), { headers: { Authorization: "Bearer " + (await gAccess(tokenId)) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status === 404 ? "Kalenderen finnes ikke lenger i Google." : r.status === 403 ? "Google Calendar API er ikke slått på, eller tilgangen mangler." : `Google Kalender svarte med feil ${r.status}.`);
  return j;
}
async function gcalEvents(feed) {
  const out = []; let pageToken = "";
  const timeMin = new Date(Date.now() - FEED_PAST_DAYS * 864e5).toISOString(), timeMax = new Date(Date.now() + FEED_FUTURE_DAYS * 864e5).toISOString();
  do {
    const j = await gGet(feed.token_id, `calendars/${encodeURIComponent(feed.gcal_id)}/events`, { singleEvents: "true", orderBy: "startTime", timeMin, timeMax, maxResults: "2500", ...(pageToken ? { pageToken } : {}) });
    for (const ev of j.items || []) {
      if (out.length >= FEED_MAX_EVENTS) break;
      if (ev.status === "cancelled" || !ev.start) continue;
      let date, st = "", en = "";
      if (ev.start.date) date = ev.start.date;
      else { const s = oslo(new Date(ev.start.dateTime)); date = s.date; st = s.time; if (ev.end && ev.end.dateTime) { const e = oslo(new Date(ev.end.dateTime)); if (e.date === s.date) en = e.time; } }
      out.push({ uid: String(ev.id), title: clean(ev.summary || "", 120) || "Avtale", date, start: st, end: en, place: clean(ev.location || "", 200), note: clean(String(ev.description || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), 300) });
    }
    pageToken = j.nextPageToken || "";
  } while (pageToken && out.length < FEED_MAX_EVENTS);
  return out;
}

app.get("/auth/gcal", throttle(30, 15 * 60e3), wrap(auth), parentOnly, (req, res) => {
  if (!googleOn()) return gFail(res, "Google er ikke slått på ennå.");
  const state = token();
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.append("Set-Cookie", `fl_gc=${state}; Path=/auth/gcal; Max-Age=600; HttpOnly; SameSite=Lax${secure}`);
  const q = new URLSearchParams({ client_id: G_ID, redirect_uri: publicBase(req) + "/auth/gcal/callback", response_type: "code", scope: "openid email " + GCAL_SCOPE,
    state, access_type: "offline", prompt: "consent", include_granted_scopes: "true", login_hint: req.user.email || "" });
  res.redirect("https://accounts.google.com/o/oauth2/v2/auth?" + q);
});
app.get("/auth/gcal/callback", throttle(30, 15 * 60e3), wrap(auth), parentOnly, wrap(async (req, res) => {
  const st = parseCookies(req.headers.cookie).fl_gc || "";
  res.append("Set-Cookie", "fl_gc=; Path=/auth/gcal; Max-Age=0; HttpOnly; SameSite=Lax");
  if (req.query.error) return gFail(res, "Koblingen til Google Kalender ble avbrutt.");
  if (!st || st !== req.query.state || !req.query.code) return gFail(res, "Koblingen tok for lang tid. Prøv igjen.");
  if (!String(req.query.scope || "").includes(GCAL_SCOPE)) return gFail(res, "Du må krysse av for at Tumli kan se kalenderne dine.");
  const tr = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: String(req.query.code), client_id: G_ID, client_secret: G_SECRET, redirect_uri: publicBase(req) + "/auth/gcal/callback", grant_type: "authorization_code" }) });
  const tj = await tr.json().catch(() => ({}));
  if (!tr.ok || !tj.refresh_token) { console.error("Google Kalender token-feil:", tr.status, tj.error); return gFail(res, "Kunne ikke koble til Google Kalender. Prøv igjen."); }
  let email = ""; try { email = JSON.parse(Buffer.from(String(tj.id_token).split(".")[1], "base64url").toString()).email || ""; } catch {}
  const { rows } = await pool.query(`insert into google_tokens (family_id, user_id, email, refresh_enc) values ($1, $2, $3, $4) returning id`, [req.user.family_id, req.user.id, clean(email, 200), encTok(tj.refresh_token)]);
  accessCache.set(rows[0].id, { token: tj.access_token, exp: Date.now() + (tj.expires_in || 3000) * 1000 });
  res.redirect("/?gcal=" + rows[0].id);
}));
async function ownToken(req, res) {
  const { rows } = await pool.query(`select id, email from google_tokens where id::text = $1 and family_id = $2`, [clean(req.params.tid, 60), req.user.family_id]);
  if (!rows[0]) { res.status(404).json({ error: "Fant ikke Google-koblingen. Koble til på nytt." }); return null; }
  return rows[0];
}
app.get("/api/gcal/:tid/calendars", wrap(auth), parentOnly, wrap(async (req, res) => {
  const t = await ownToken(req, res); if (!t) return;
  const j = await gGet(t.id, "users/me/calendarList", { maxResults: "250", minAccessRole: "reader" });
  const used = new Set((await pool.query(`select gcal_id from feeds where family_id = $1 and kind = 'gcal'`, [req.user.family_id])).rows.map((r) => r.gcal_id));
  res.json({ email: t.email, calendars: (j.items || []).map((c) => ({ id: c.id, name: clean(c.summaryOverride || c.summary || "", 60), primary: !!c.primary, color: /^#[0-9a-f]{6}$/i.test(c.backgroundColor || "") ? c.backgroundColor : "", added: used.has(c.id) })) });
}));
app.post("/api/gcal/:tid/feeds", throttle(20, 60 * 60e3), wrap(auth), parentOnly, wrap(async (req, res) => {
  const t = await ownToken(req, res); if (!t) return;
  const list = Array.isArray(req.body.calendars) ? req.body.calendars.slice(0, 10) : [];
  if (!list.length) return res.status(400).json({ error: "Velg minst én kalender." });
  const count = (await pool.query(`select count(*)::int n from feeds where family_id = $1`, [req.user.family_id])).rows[0].n;
  if (count + list.length > 10) return res.status(400).json({ error: "Maks 10 kalendere og abonnement per familie." });
  let total = 0; const errors = [];
  for (const c of list) {
    const gid = clean(c.id, 300), name = clean(c.name, 40) || "Google Kalender";
    const who = Array.isArray(c.who) ? c.who.map((x) => clean(String(x), 40)).slice(0, 20) : [];
    if (!gid) continue;
    const ex = await pool.query(`select id from feeds where family_id = $1 and kind = 'gcal' and gcal_id = $2`, [req.user.family_id, gid]);
    if (ex.rows[0]) continue;
    const { rows } = await pool.query(`insert into feeds (family_id, name, url, who, kind, gcal_id, token_id) values ($1, $2, $3, $4, 'gcal', $5, $6) returning *`,
      [req.user.family_id, name, "google:" + gid, JSON.stringify(who), gid, t.id]);
    const r = await syncFeed(rows[0]);
    if (r.ok) total += r.count; else errors.push(`${name}: ${r.error}`);
  }
  res.json({ ok: true, count: total, errors });
}));

app.get("/api/feeds", wrap(auth), wrap(async (req, res) => {
  const { rows } = await pool.query(`select * from feeds where family_id = $1 order by created_at`, [req.user.family_id]);
  res.json({ feeds: rows.map(feedRow) });
}));
app.post("/api/feeds", throttle(20, 60 * 60e3), wrap(auth), wrap(async (req, res) => {
  const url = normalizeFeedUrl(req.body.url);
  const name = clean(req.body.name, 40) || "Kalender";
  const who = Array.isArray(req.body.who) ? req.body.who.map((x) => clean(String(x), 40)).slice(0, 20) : [];
  if (!url) return res.status(400).json({ error: "Lim inn en gyldig iCal-lenke (begynner med https:// eller webcal://)." });
  const count = await pool.query(`select count(*)::int n from feeds where family_id = $1`, [req.user.family_id]);
  if (count.rows[0].n >= 10) return res.status(400).json({ error: "Maks 10 kalenderabonnement per familie." });
  const { rows } = await pool.query(`insert into feeds (family_id, name, url, who) values ($1, $2, $3, $4) returning *`, [req.user.family_id, name, url, JSON.stringify(who)]);
  const r = await syncFeed(rows[0]);
  if (!r.ok) { await pool.query(`delete from feeds where id = $1`, [rows[0].id]); return res.status(400).json({ error: r.error }); }
  const f = await pool.query(`select * from feeds where id = $1`, [rows[0].id]);
  res.json({ feed: feedRow(f.rows[0]), count: r.count });
}));
app.post("/api/feeds/:id/sync", throttle(30, 60 * 60e3), wrap(auth), wrap(async (req, res) => {
  const { rows } = await pool.query(`select * from feeds where id::text = $1 and family_id = $2`, [clean(req.params.id, 60), req.user.family_id]);
  if (!rows[0]) return res.status(404).json({ error: "Fant ikke abonnementet." });
  const r = await syncFeed(rows[0]);
  if (!r.ok) return res.status(502).json({ error: r.error });
  res.json({ ok: true, count: r.count });
}));
app.delete("/api/feeds/:id", wrap(auth), wrap(async (req, res) => {
  const id = clean(req.params.id, 60);
  const { rows } = await pool.query(`delete from feeds where id::text = $1 and family_id = $2 returning id, token_id`, [id, req.user.family_id]);
  if (rows[0]) await pool.query(`delete from events where family_id = $1 and data->>'source' = $2`, [req.user.family_id, id]);
  // Siste Google-kalender fjernet: trekk tilbake tilgangen hos Google og slett nøkkelen
  if (rows[0] && rows[0].token_id) {
    const left = await pool.query(`select 1 from feeds where token_id = $1 limit 1`, [rows[0].token_id]);
    if (!left.rows[0]) {
      const t = await pool.query(`delete from google_tokens where id = $1 returning refresh_enc`, [rows[0].token_id]);
      accessCache.delete(rows[0].token_id);
      if (t.rows[0]) { try { await fetch("https://oauth2.googleapis.com/revoke", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: decTok(t.rows[0].refresh_enc) }) }); } catch {} }
    }
  }
  res.json({ ok: true });
}));

// Synkroniser alle abonnement hvert 30. minutt
let feedsRunning = false;
async function syncAllFeeds() {
  if (feedsRunning) return; feedsRunning = true;
  try {
    const { rows } = await pool.query(`select * from feeds where last_sync is null or last_sync < now() - interval '25 minutes'`);
    for (const f of rows) await syncFeed(f);
  } catch (e) { console.error("Feed-synk", e.message); } finally { feedsRunning = false; }
}
setInterval(syncAllFeeds, 30 * 60e3);
setTimeout(syncAllFeeds, 20e3);

// Lokale filer for tekstgjenkjenning (OCR) i nettleseren
const vendorOpts = { maxAge: PROD ? "30d" : 0, immutable: PROD };
app.use("/vendor/tesseract", express.static(path.join(__dirname, "node_modules/tesseract.js/dist"), vendorOpts));
app.use("/vendor/tesseract-core", express.static(path.join(__dirname, "node_modules/tesseract.js-core"), vendorOpts));
app.use("/vendor/lang", express.static(path.join(__dirname, "node_modules/@tesseract.js-data/nor/4.0.0"), vendorOpts));

// Helsesjekk for Render og oppetidsovervåking: sjekker også databasen
const STARTED = Date.now();
// ---------- Logg inn med Google (OpenID Connect, «authorization code»-flyt) ----------
// Slås på med GOOGLE_CLIENT_ID og GOOGLE_CLIENT_SECRET. Redirect-URI i Google Cloud:
// <PUBLIC_URL>/auth/google/callback
const G_ID = process.env.GOOGLE_CLIENT_ID || "", G_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const googleOn = () => !!(G_ID && G_SECRET);
const publicBase = (req) => process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get("host")}`;
const gFail = (res, msg) => res.redirect("/?loginerr=" + encodeURIComponent(msg));

app.get("/auth/google", throttle(30, 15 * 60e3), (req, res) => {
  if (!googleOn()) return gFail(res, "Innlogging med Google er ikke slått på ennå.");
  const state = token();
  const invite = clean(req.query.invite, 100);
  const cookie = Buffer.from(JSON.stringify({ s: state, i: invite })).toString("base64url");
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.append("Set-Cookie", `fl_g=${cookie}; Path=/auth/google; Max-Age=600; HttpOnly; SameSite=Lax${secure}`);
  const q = new URLSearchParams({ client_id: G_ID, redirect_uri: publicBase(req) + "/auth/google/callback", response_type: "code", scope: "openid email profile", state, prompt: "select_account" });
  res.redirect("https://accounts.google.com/o/oauth2/v2/auth?" + q);
});

app.get("/auth/google/callback", throttle(30, 15 * 60e3), wrap(async (req, res) => {
  if (!googleOn()) return gFail(res, "Innlogging med Google er ikke slått på ennå.");
  let st = {}; try { st = JSON.parse(Buffer.from(parseCookies(req.headers.cookie).fl_g || "", "base64url").toString()); } catch {}
  res.append("Set-Cookie", "fl_g=; Path=/auth/google; Max-Age=0; HttpOnly; SameSite=Lax");
  if (req.query.error) return gFail(res, "Innloggingen med Google ble avbrutt.");
  if (!st.s || st.s !== req.query.state || !req.query.code) return gFail(res, "Innloggingen tok for lang tid. Prøv igjen.");
  const tr = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: String(req.query.code), client_id: G_ID, client_secret: G_SECRET, redirect_uri: publicBase(req) + "/auth/google/callback", grant_type: "authorization_code" }) });
  const tj = await tr.json().catch(() => ({}));
  if (!tr.ok || !tj.id_token) { console.error("Google token-feil:", tr.status, tj.error); return gFail(res, "Kunne ikke logge inn med Google. Prøv igjen."); }
  // ID-tokenet kommer rett fra Google over TLS, så vi sjekker innholdet uten å verifisere signaturen selv
  let c = {}; try { c = JSON.parse(Buffer.from(tj.id_token.split(".")[1], "base64url").toString()); } catch {}
  const okIss = c.iss === "https://accounts.google.com" || c.iss === "accounts.google.com";
  if (!okIss || c.aud !== G_ID || !c.sub || (c.exp || 0) * 1000 < Date.now()) return gFail(res, "Kunne ikke bekrefte Google-kontoen.");
  if (!c.email || c.email_verified !== true) return gFail(res, "Google-kontoen har ingen bekreftet e-postadresse.");
  const email = clean(c.email, 200).toLowerCase(), sub = String(c.sub);

  const client = await pool.connect();
  try {
    await client.query("begin");
    let u = (await client.query(`select id from users where google_sub = $1`, [sub])).rows[0];
    if (!u) {
      // Finnes det en konto med samme (bekreftede) e-post, kobles Google til den
      u = (await client.query(`select id from users where lower(email) = $1`, [email])).rows[0];
      if (u) await client.query(`update users set google_sub = $1 where id = $2`, [sub, u.id]);
    }
    if (!u) {
      const name = clean(c.name || [c.given_name, c.family_name].filter(Boolean).join(" ") || email.split("@")[0], 60);
      const j = await joinOrCreateFamily(client, name, clean(st.i, 100));
      if (j.error) { await client.query("rollback"); return gFail(res, j.error); }
      const hash = await bcrypt.hash(token(), 11); // tilfeldig passord: kan settes senere med «Glemt passord»
      u = (await client.query(
        `insert into users (family_id, name, email, password_hash, role, kind, member_id, google_sub, pw_set) values ($1, $2, $3, $4, $5, $6, $7, $8, false) returning id`,
        [j.familyId, name, email, hash, j.role, j.kind, j.memberId, sub])).rows[0];
    }
    await client.query("commit");
    await createSession(res, u.id);
    res.redirect("/");
  } catch (e) { await client.query("rollback").catch(() => {}); throw e; } finally { client.release(); }
}));

// Render bruker /livez: svarer 200 så lenge appen kjører, så en ny versjon kan gå live
// selv om databasen er nede (da viser appen en feilside og kobler til igjen av seg selv).
// /healthz sjekker også databasen og brukes til oppetidsvarsel.
app.get("/livez", (req, res) => { res.setHeader("Cache-Control", "no-store"); res.json({ ok: true, db: dbReady, version: VERSION }); });
app.get("/healthz", async (req, res) => {
  let db = false;
  try { await Promise.race([pool.query("select 1"), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 3000))]); db = true; } catch {}
  res.setHeader("Cache-Control", "no-store");
  const ok = db && dbReady;
  res.status(ok ? 200 : 503).json({ ok, db, ready: dbReady, ...(dbReady ? {} : { error: (dbError.split(" ")[0] || "venter").slice(0, 40) }), version: VERSION, env: APP_ENV, uptimeMin: Math.round((Date.now() - STARTED) / 60000) });
});

// Driftsmelding som vises i appen for alle (settes fra /admin)
async function currentStatus() {
  try { const r = await pool.query(`select message, level, updated_at from app_status where id = 1`); const x = r.rows[0]; return x && x.message ? { message: x.message, level: x.level, updatedAt: x.updated_at, env: APP_ENV } : { message: "", env: APP_ENV }; }
  catch { return { message: "", env: APP_ENV }; }
}
app.get("/api/status", wrap(async (req, res) => { res.setHeader("Cache-Control", "no-store"); res.json({ ...(await currentStatus()), version: VERSION, google: googleOn() }); }));
app.put("/api/admin/status", wrap(auth), wrap(async (req, res) => {
  if (!ADMIN_EMAILS.includes(String(req.user.email).toLowerCase())) return res.status(403).json({ error: "Ingen tilgang." });
  const message = clean(req.body.message, 300), level = ["info", "warn", "down"].includes(req.body.level) ? req.body.level : "info";
  await pool.query(`insert into app_status (id, message, level, updated_at) values (1, $1, $2, now()) on conflict (id) do update set message = excluded.message, level = excluded.level, updated_at = now()`, [message, level]);
  res.json(await currentStatus());
}));

// Feil fra nettleseren logges på serveren (og i Sentry hvis slått på)
app.post("/api/client-error", throttle(20, 10 * 60e3), (req, res) => {
  const b = req.body || {};
  const msg = clean(b.message, 500), where = clean(b.url, 200), stack = clean(b.stack, 2000);
  console.error(`[klientfeil] ${msg} @ ${where}\n${stack}`);
  if (Sentry) Sentry.captureMessage(`Klientfeil: ${msg}`, { level: "error", extra: { url: where, stack, ua: clean(req.get("user-agent"), 200) } });
  res.json({ ok: true });
});

app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"], maxAge: PROD ? "1h" : 0 }));
app.get("/h/:token", (req, res) => { res.setHeader("Referrer-Policy", "no-referrer"); res.setHeader("X-Robots-Tag", "noindex"); res.sendFile(path.join(__dirname, "public", "help.html")); });
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

if (Sentry) Sentry.setupExpressErrorHandler(app);
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Noe gikk galt på serveren. Prøv igjen." });
});

// Expired sessions/invites are cleaned up hourly
setInterval(() => {
  pool.query(`delete from password_resets where expires_at < now() - interval '1 day'; delete from activity where day < now() - interval '400 days'; delete from sessions where expires_at < now(); delete from invites where expires_at < now() - interval '30 days'; delete from notes where data->>'date' < to_char(now() - interval '30 days', 'YYYY-MM-DD'); delete from confirmations where date < to_char(now() - interval '60 days', 'YYYY-MM-DD'); delete from help_requests where expires_at < now() - interval '30 days'; delete from skips where date < to_char(now() - interval '60 days', 'YYYY-MM-DD'); update chore_runs set photo_id = null where photo_id in (select id from photos where created_at < now() - interval '30 days'); delete from photos where created_at < now() - interval '30 days'; delete from google_tokens g where created_at < now() - interval '1 day' and not exists (select 1 from feeds f where f.token_id = g.id)`).catch(() => {});
}, 3600e3);

app.listen(PORT, () => console.log(`Tumli kjører på port ${PORT} (${APP_ENV}, versjon ${VERSION}${Sentry ? ", Sentry på" : ""})`));
async function connectDb() {
  try {
    await migrate();
    dbReady = true; dbError = "";
    console.log("Databasen er klar.");
  } catch (e) {
    const msg = e && (e.code ? `${e.code} ${e.message}` : e.message) || String(e);
    if (msg !== dbError) { console.error("Får ikke kontakt med databasen (prøver igjen hvert 15. sekund):", msg); if (Sentry) Sentry.captureException(e); }
    dbError = msg;
    setTimeout(connectDb, 15000);
  }
}
connectDb();
