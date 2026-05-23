import { WEEKLY_TOPICS } from "../../../bannerman-cm-config.js";

const DAILY = {
  0: [{ p:"instagram", t:"story_series", h:10 }, { p:"twitter", t:"tweet", h:11 }],
  1: [{ p:"blog", t:"blog_post_a", h:7 }, { p:"instagram", t:"carousel", h:8 }, { p:"twitter", t:"tweet", h:8 }, { p:"linkedin", t:"company_post", h:9 }, { p:"tiktok", t:"script", h:12 }],
  2: [{ p:"linkedin", t:"personal_post", h:8 }, { p:"tiktok", t:"script", h:10 }, { p:"twitter", t:"tweet", h:12 }, { p:"instagram", t:"reel_script", h:17 }],
  3: [{ p:"instagram", t:"static_graphic", h:12 }, { p:"twitter", t:"tweet", h:12 }, { p:"tiktok", t:"script", h:15 }],
  4: [{ p:"blog", t:"blog_post_b", h:7 }, { p:"instagram", t:"carousel", h:8 }, { p:"linkedin", t:"company_post", h:8 }, { p:"twitter", t:"tweet", h:9 }, { p:"tiktok", t:"script", h:12 }],
  5: [{ p:"instagram", t:"reel_script", h:7 }, { p:"tiktok", t:"script", h:10 }, { p:"twitter", t:"tweet", h:12 }, { p:"linkedin", t:"personal_post", h:15 }],
  6: [{ p:"instagram", t:"product_demo", h:10 }, { p:"tiktok", t:"script", h:10 }, { p:"twitter", t:"thread", h:11 }],
};

const GENERATORS = {
  blog_post_a:"blog",
  blog_post_b:"blog",
  carousel:"carousel",
  reel_script:"tiktok",
  static_graphic:"static",
  product_demo:"carousel",
  story_series:"static",
  script:"tiktok",
  company_post:"linkedin",
  personal_post:"linkedin",
  tweet:"tweet",
  thread:"tweet",
};

export function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

export function requireAutomationKey(request, env) {
  const required = env.CM_AUTOMATION_KEY;
  if (!required) {
    return json({ error: { message: "Server misconfiguration: CM_AUTOMATION_KEY is not set." } }, 500);
  }
  const provided = request.headers.get("x-cm-automation-key") || "";
  if (provided !== required) {
    return json({ error: { message: "Unauthorized automation key." } }, 401);
  }
  return null;
}

export function buildQueueRows(startDate = new Date(), days = 365) {
  const rows = [];
  for (let dayOffset = 0; dayOffset < days; dayOffset += 1) {
    const date = new Date(startDate);
    date.setDate(startDate.getDate() + dayOffset);
    const slots = DAILY[date.getDay()] || [];
    const week = Math.min(Math.floor(dayOffset / 7) + 1, 52);

    for (const slot of slots) {
      const scheduledAt = new Date(date);
      scheduledAt.setHours(slot.h, 0, 0, 0);
      rows.push({
        task_id: `${date.toISOString().slice(0,10)}_${slot.p}_${slot.t}`,
        date: date.toISOString().slice(0,10),
        scheduled_at: scheduledAt.toISOString(),
        platform: slot.p,
        content_type: slot.t,
        generator_type: GENERATORS[slot.t] || "static",
        week,
        status: "pending",
      });
    }
  }
  return rows;
}

// ── Neon DB helpers (replaced Supabase REST) ─────────────────────────────────
// Accepts the same PostgREST-style path strings callers already pass.
// Operators supported: eq, lte, gte, lt, gt, neq
// POST uses ON CONFLICT (task_id) DO UPDATE (merge-duplicates behaviour).

function _parsePostgREST(path) {
  const qMark = path.indexOf("?");
  const table = qMark === -1 ? path : path.slice(0, qMark);
  const params = new URLSearchParams(qMark === -1 ? "" : path.slice(qMark + 1));
  const filters = [];
  const orderBy = [];
  let limit = null;
  let select = null;
  const opMap = { eq: "=", lte: "<=", gte: ">=", lt: "<", gt: ">", neq: "!=" };

  for (const [key, raw] of params.entries()) {
    if (key === "select") {
      select = raw.split(",").map((c) => c.trim());
    } else if (key === "order") {
      for (const part of raw.split(",")) {
        const [col, dir = "asc"] = part.trim().split(".");
        orderBy.push(`${col} ${dir.toUpperCase() === "DESC" ? "DESC" : "ASC"}`);
      }
    } else if (key === "limit") {
      limit = Math.max(1, Math.min(500, parseInt(raw, 10) || 10));
    } else {
      const dotIdx = raw.indexOf(".");
      if (dotIdx !== -1) {
        const op = opMap[raw.slice(0, dotIdx)] || "=";
        filters.push({ col: key, op, val: decodeURIComponent(raw.slice(dotIdx + 1)) });
      }
    }
  }
  return { table, filters, select, orderBy, limit };
}

async function _neonSql(env, query, params = []) {
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const { neon } = await import("@neondatabase/serverless");
  return neon(env.DATABASE_URL)(query, params);
}

export async function supabaseRequest(env, path, method = "GET", body) {
  const { table, filters, select, orderBy, limit } = _parsePostgREST(path);

  if (method === "GET") {
    const cols = select ? select.join(", ") : "*";
    const vals = filters.map((f) => f.val);
    const where = filters.length
      ? "WHERE " + filters.map((f, i) => `${f.col} ${f.op} $${i + 1}`).join(" AND ")
      : "";
    const order = orderBy.length ? `ORDER BY ${orderBy.join(", ")}` : "";
    const lim = limit ? `LIMIT ${limit}` : "";
    return _neonSql(env, `SELECT ${cols} FROM ${table} ${where} ${order} ${lim}`.replace(/\s+/g, " ").trim(), vals);
  }

  if (method === "POST") {
    const rows = Array.isArray(body) ? body : [body];
    if (!rows.length) return [];
    const cols = Object.keys(rows[0]);
    const allVals = [];
    const placeholders = rows.map((row, ri) => {
      cols.forEach((c) => allVals.push(row[c] ?? null));
      return `(${cols.map((_, ci) => `$${ri * cols.length + ci + 1}`).join(", ")})`;
    });
    const updateCols = cols.filter((c) => c !== "task_id");
    const onConflict = updateCols.length
      ? `ON CONFLICT (task_id) DO UPDATE SET ${updateCols.map((c) => `${c} = EXCLUDED.${c}`).join(", ")}`
      : "ON CONFLICT (task_id) DO NOTHING";
    return _neonSql(env, `INSERT INTO ${table} (${cols.join(", ")}) VALUES ${placeholders.join(", ")} ${onConflict}`, allVals);
  }

  if (method === "PATCH") {
    const updateCols = Object.keys(body);
    const setVals = updateCols.map((c) => body[c]);
    const setClauses = updateCols.map((c, i) => `${c} = $${i + 1}`).join(", ");
    const filterVals = filters.map((f) => f.val);
    const whereClauses = filters.map((f, i) => `${f.col} ${f.op} $${setVals.length + i + 1}`).join(" AND ");
    return _neonSql(
      env,
      `UPDATE ${table} SET ${setClauses}${whereClauses ? ` WHERE ${whereClauses}` : ""}`,
      [...setVals, ...filterVals]
    );
  }

  throw new Error(`Unsupported method: ${method}`);
}

export async function supabaseCount(env, path) {
  const { table, filters } = _parsePostgREST(path);
  const vals = filters.map((f) => f.val);
  const where = filters.length
    ? "WHERE " + filters.map((f, i) => `${f.col} ${f.op} $${i + 1}`).join(" AND ")
    : "";
  const rows = await _neonSql(env, `SELECT COUNT(*) AS n FROM ${table} ${where}`.trim(), vals);
  return parseInt(rows[0]?.n ?? "0", 10);
}

export function topicForWeek(week) {
  return WEEKLY_TOPICS[Math.min(Math.max(week, 1) - 1, 51)];
}
