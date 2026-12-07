
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
};

const ORES = {
  stone: { weight: 45, min: 1, max: 3 },
  coal: { weight: 30, min: 3, max: 5 },
  iron: { weight: 15, min: 5, max: 8 },
  gold: { weight: 7, min: 9, max: 13 },
  diamond: { weight: 3, min: 15, max: 20 }
};

const MINE_COOLDOWN_MS = 15000;
const INVENTORY_LIMIT = 25;
const RAINBOW_CHANCE = 0.30;

function response(data, status = 200, origin = "*") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...JSON_HEADERS,
      "access-control-allow-origin": origin,
      "access-control-allow-headers": "content-type, x-telegram-init-data",
      "access-control-allow-methods": "GET, POST, OPTIONS"
    }
  });
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function chooseOre() {
  const roll = Math.random() * 100;
  let total = 0;

  for (const [name, ore] of Object.entries(ORES)) {
    total += ore.weight;
    if (roll < total) return name;
  }

  return "stone";
}

function inventoryTotal(player) {
  return (
    Number(player.stone || 0) +
    Number(player.coal || 0) +
    Number(player.iron || 0) +
    Number(player.gold || 0) +
    Number(player.diamond || 0) +
    Number(player.rainbow_ore || 0)
  );
}

function normalizeCode(value) {
  return String(value || "").trim().toUpperCase();
}

async function telegramUser(initData, botToken) {
  if (!initData || !botToken) return null;

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");

  if (!hash) return null;

  params.delete("hash");

  const entries = [...params.entries()].sort(([a], [b]) =>
    a.localeCompare(b)
  );

  const dataCheckString = entries
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const encoder = new TextEncoder();

  const secretKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const secret = await crypto.subtle.sign(
    "HMAC",
    secretKey,
    encoder.encode(botToken)
  );

  const signingKey = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const calculated = await crypto.subtle.sign(
    "HMAC",
    signingKey,
    encoder.encode(dataCheckString)
  );

  const calculatedHex = [...new Uint8Array(calculated)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");

  if (calculatedHex.length !== hash.length) return null;

  let difference = 0;
  for (let i = 0; i < hash.length; i++) {
    difference |= calculatedHex.charCodeAt(i) ^ hash.charCodeAt(i);
  }

  if (difference !== 0) return null;

  const authDate = Number(params.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);

  if (!authDate || now - authDate > 300 || authDate > now + 30) {
    return null;
  }

  try {
    const user = JSON.parse(params.get("user") || "{}");

    if (!Number.isSafeInteger(Number(user.id)) || Number(user.id) <= 0) {
      return null;
    }

    return {
      id: Number(user.id),
      username: user.username || null,
      first_name: user.first_name || "Miner"
    };
  } catch {
    return null;
  }
}

async function db(env, path, options = {}) {
  const url = `${env.SUPABASE_URL}/rest/v1/${path}`;

  const headers = {
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    "content-type": "application/json",
    ...(options.headers || {})
  };

  const result = await fetch(url, {
    method: options.method || "GET",
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  const text = await result.text();

  if (!result.ok) {
    console.error("Supabase error:", result.status, text);
    throw new Error("Database request failed");
  }

  return text ? JSON.parse(text) : null;
}

async function getPlayer(env, user) {
  const rows = await db(
    env,
    `players?telegram_id=eq.${user.id}&select=*`
  );

  if (rows.length) return rows[0];

  const created = await db(env, "players", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: {
      telegram_id: user.id,
      username: user.username,
      display_name: user.first_name
    }
  });

  return created[0];
}

async function updatePlayer(env, id, values) {
  return db(env, `players?telegram_id=eq.${id}`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: {
      ...values,
      updated_at: new Date().toISOString()
    }
  });
}

async function isOwner(env, userId) {
  return Boolean(env.OWNER_ID) &&
    String(userId) === String(env.OWNER_ID);
}

async function requireOwner(env, user) {
  if (!(await isOwner(env, user.id))) {
    throw new Error("OWNER_ONLY");
  }
}

async function getSetting(env, key) {
  const rows = await db(
    env,
    `game_settings?setting_key=eq.${encodeURIComponent(key)}&select=*`
  );

  return rows[0]?.setting_value ?? null;
}

async function setSetting(env, key, value) {
  return db(env, "game_settings", {
    method: "POST",
    headers: {
      Prefer: "resolution=merge-duplicates,return=representation"
    },
    body: {
      setting_key: key,
      setting_value: value,
      updated_at: new Date().toISOString()
    }
  });
}

async function handleMe(env, user) {
  const player = await getPlayer(env, user);

  const events = await db(
    env,
    "game_events?active=eq.true&select=event_key,event_name,starts_at,ends_at,config"
  );

  const updateText = await getSetting(env, "update_text");
  const multiplier = await getSetting(env, "global_multiplier");

  return {
    success: true,
    player,
    inventory: {
      stone: player.stone,
      coal: player.coal,
      iron: player.iron,
      gold: player.gold,
      diamond: player.diamond,
      rainbow_ore: player.rainbow_ore
    },
    inventory_total: inventoryTotal(player),
    inventory_limit: INVENTORY_LIMIT,
    events,
    multiplier: Number(multiplier?.value || 1),
    update_text: updateText?.text || "Обновление скоро!",
    is_owner: await isOwner(env, user.id)
  };
}

async function handleMine(env, user) {
  const player = await getPlayer(env, user);

  if (player.banned_until &&
      new Date(player.banned_until).getTime() > Date.now()) {
    return {
      success: false,
      message: "Аккаунт временно заблокирован."
    };
  }

  const now = Date.now();
  const lastMine = player.last_mine_at
    ? new Date(player.last_mine_at).getTime()
    : 0;

  const remaining = MINE_COOLDOWN_MS - (now - lastMine);

  if (remaining > 0) {
    return {
      success: false,
      message: "Подожди перед следующей добычей.",
      cooldown_ms: remaining
    };
  }

  if (inventoryTotal(player) >= INVENTORY_LIMIT) {
    return {
      success: false,
      message: "Инвентарь заполнен. Продай руду на рынке."
    };
  }

  const events = await db(
    env,
    "game_events?active=eq.true&select=event_key,config,ends_at"
  );

  const rainbowEvent = events.find(event =>
    event.event_key === "rainbow_ore" &&
    (!event.ends_at || new Date(event.ends_at).getTime() > now)
  );

  let ore;

  if (rainbowEvent && Math.random() < RAINBOW_CHANCE) {
    ore = "rainbow_ore";
  } else {
    ore = chooseOre();
  }

  const values = {
    [ore]: Number(player[ore] || 0) + 1,
    last_mine_at: new Date().toISOString()
  };

  await updatePlayer(env, user.id, values);

  return {
    success: true,
    ore,
    message: ore === "rainbow_ore"
      ? "🌈 Ты нашёл радужную руду!"
      : `Ты добыл: ${ore}`,
    inventory_total: inventoryTotal(player) + 1,
    cooldown_ms: MINE_COOLDOWN_MS
  };
}

async function handleSell(env, user) {
  const player = await getPlayer(env, user);

  let earned = 0;
  const details = {};

  for (const [name, ore] of Object.entries(ORES)) {
    const amount = Number(player[name] || 0);

    if (amount > 0) {
      const price = randomInt(ore.min, ore.max);
      const value = price * amount;

      earned += value;
      details[name] = {
        amount,
        price,
        earned: value
      };
    }
  }

  if (player.rainbow_ore > 0) {
    return {
      success: false,
      message: "Продажа радужной руды пока не настроена."
    };
  }

  if (earned <= 0) {
    return {
      success: false,
      message: "В инвентаре нет руды для продажи."
    };
  }

  await updatePlayer(env, user.id, {
    stone: 0,
    coal: 0,
    iron: 0,
    gold: 0,
    diamond: 0,
    coins: Number(player.coins || 0) + earned
  });

  return {
    success: true,
    earned,
    balance: Number(player.coins || 0) + earned,
    details
  };
}

async function handleRedeem(env, user, body) {
  const code = normalizeCode(body.code);

  if (!code || code.length > 64) {
    return { success: false, message: "Некорректный промокод." };
  }

  await getPlayer(env, user);

  const result = await db(env, "rpc/redeem_promo_code", {
    method: "POST",
    body: {
      p_telegram_id: user.id,
      p_code: code
    }
  });

  return result;
}

async function handleEvents(env) {
  const events = await db(
    env,
    "game_events?select=*&order=created_at.desc"
  );

  return { success: true, events };
}

async function handleMonster(env) {
  const rows = await db(env, "monster_state?id=eq.1&select=*");

  return {
    success: true,
    monster: rows[0] || null
  };
}

async function handleAdmin(env, user, body) {
  await requireOwner(env, user);

  const action = String(body.action || "");

  if (action === "set_update_text") {
    const text = String(body.text || "").slice(0, 500);

    await setSetting(env, "update_text", { text });

    return { success: true, message: "Текст обновления изменён." };
  }

  if (action === "set_multiplier") {
    const value = Number(body.value);

    if (![1, 2, 3, 6, 10, 16].includes(value)) {
      throw new Error("INVALID_MULTIPLIER");
    }

    await setSetting(env, "global_multiplier", { value });

    return { success: true, multiplier: value };
  }

  if (action === "create_event") {
    const eventKey = String(body.event_key || "").trim();
    const eventName = String(body.event_name || "").trim();
    const durationMinutes = Number(body.duration_minutes);

    if (!eventKey || !eventName ||
        !Number.isFinite(durationMinutes) ||
        durationMinutes <= 0 ||
        durationMinutes > 100000) {
      throw new Error("INVALID_EVENT");
    }

    const startsAt = new Date();
    const endsAt = new Date(Date.now() + durationMinutes * 60000);

    await db(env, "game_events", {
      method: "POST",
      headers: {
        Prefer: "resolution=merge-duplicates,return=representation"
      },
      body: {
        event_key: eventKey,
        event_name: eventName,
        active: true,
        starts_at: startsAt.toISOString(),
        ends_at: endsAt.toISOString(),
        config: body.config || {}
      }
    });

    return { success: true, message: "Событие запущено." };
  }

  if (action === "stop_event") {
    const eventKey = String(body.event_key || "").trim();

    await db(
      env,
      `game_events?event_key=eq.${encodeURIComponent(eventKey)}`,
      {
        method: "PATCH",
        body: {
          active: false,
          updated_at: new Date().toISOString()
        }
      }
    );

    return { success: true, message: "Событие остановлено." };
  }

  if (action === "create_promo") {
    const code = normalizeCode(body.code);
    const rewardType = String(body.reward_type || "");
    const rewardAmount = Number(body.reward_amount);
    const maxUses = Number(body.max_uses);
    const expiresAt = body.expires_at
      ? new Date(body.expires_at).toISOString()
      : null;

    const allowedRewards = [
      "coins", "stone", "coal", "iron",
      "gold", "diamond", "rainbow_ore"
    ];

    if (!/^[A-Z0-9_-]{3,64}$/.test(code) ||
        !allowedRewards.includes(rewardType) ||
        !Number.isInteger(rewardAmount) ||
        rewardAmount <= 0 ||
        !Number.isInteger(maxUses) ||
        maxUses <= 0) {
      throw new Error("INVALID_PROMO");
    }

    await db(env, "promo_codes", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: {
        code,
        reward_type: rewardType,
        reward_amount: rewardAmount,
        max_uses: maxUses,
        expires_at: expiresAt,
        created_by: user.id
      }
    });

    // The code is returned only to the authenticated owner.
    return {
      success: true,
      message: "Промокод создан.",
      code
    };
  }

  if (action === "list_promos") {
    const promos = await db(
      env,
      "promo_codes?select=*&order=created_at.desc"
    );

    return { success: true, promos };
  }

  if (action === "ban_player") {
    const targetId = Number(body.telegram_id);
    const minutes = Number(body.minutes);

    if (!Number.isSafeInteger(targetId) ||
        targetId <= 0 ||
        !Number.isFinite(minutes) ||
        minutes <= 0 ||
        minutes > 525600) {
      throw new Error("INVALID_BAN");
    }

    await updatePlayer(env, targetId, {
      banned_until: new Date(Date.now() + minutes * 60000).toISOString()
    });

    return { success: true, message: "Игрок временно заблокирован." };
  }

  if (action === "unban_player") {
    const targetId = Number(body.telegram_id);

    if (!Number.isSafeInteger(targetId) || targetId <= 0) {
      throw new Error("INVALID_PLAYER");
    }

    await updatePlayer(env, targetId, { banned_until: null });

    return { success: true, message: "Блокировка снята." };
  }

  if (action === "monster_start") {
    await db(env, "monster_state?id=eq.1", {
      method: "PATCH",
      body: {
        active: true,
        hp: 25,
        max_hp: 25,
        defeated_at: null,
        updated_at: new Date().toISOString()
      }
    });

    return { success: true, message: "Монстр запущен." };
  }

  if (action === "monster_stop") {
    await db(env, "monster_state?id=eq.1", {
      method: "PATCH",
      body: {
        active: false,
        updated_at: new Date().toISOString()
      }
    });

    return { success: true, message: "Монстр остановлен." };
  }

  if (action === "stats") {
    const players = await db(
      env,
      "players?select=telegram_id,coins"
    );

    return {
      success: true,
      players_count: players.length,
      total_coins: players.reduce(
        (sum, player) => sum + Number(player.coins || 0), 0
      )
    };
  }

  throw new Error("UNKNOWN_ADMIN_ACTION");
}

async function route(request, env, user, body) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "GET" && path === "/api/me") {
    return handleMe(env, user);
  }

  if (request.method === "POST" && path === "/api/mine") {
    return handleMine(env, user);
  }

  if (request.method === "POST" && path === "/api/sell") {
    return handleSell(env, user);
  }

  if (request.method === "POST" && path === "/api/redeem") {
    return handleRedeem(env, user, body);
  }

  if (request.method === "GET" && path === "/api/events") {
    return handleEvents(env);
  }

  if (request.method === "GET" && path === "/api/monster") {
    return handleMonster(env);
  }

  if (request.method === "POST" && path === "/api/admin") {
    return handleAdmin(env, user, body);
  }

  return { success: false, message: "Маршрут не найден." };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("origin") || "*";

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": origin,
          "access-control-allow-headers": "content-type, x-telegram-init-data",
          "access-control-allow-methods": "GET, POST, OPTIONS"
        }
      });
    }

    if (!env.SUPABASE_URL ||
        !env.SUPABASE_SERVICE_ROLE_KEY ||
        !env.BOT_TOKEN ||
        !env.OWNER_ID) {
      return response(
        { success: false, message: "Сервер не настроен." },
        500,
        origin
      );
    }

    if (!["GET", "POST"].includes(request.method)) {
      return response(
        { success: false, message: "Method not allowed." },
        405,
        origin
      );
    }

    try {
      const initData = request.headers.get("x-telegram-init-data");
      const user = await telegramUser(initData, env.BOT_TOKEN);

      if (!user) {
        return response(
          { success: false, message: "Проверка Telegram не пройдена." },
          401,
          origin
        );
      }

      let body = {};

      if (request.method === "POST") {
        body = await request.json();

        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return response(
            { success: false, message: "Некорректный запрос." },
            400,
            origin
          );
        }
      }

      const result = await route(request, env, user, body);

      return response(result, 200, origin);
    } catch (error) {
      console.error("THE MINE Worker error:", error);

      const messages = {
        OWNER_ONLY: "Доступ только владельцу.",
        INVALID_MULTIPLIER: "Недопустимый множитель.",
        INVALID_EVENT: "Некорректные параметры события.",
        INVALID_PROMO: "Некорректные параметры промокода.",
        INVALID_BAN: "Некорректные параметры блокировки.",
        INVALID_PLAYER: "Некорректный ID игрока.",
        UNKNOWN_ADMIN_ACTION: "Неизвестное действие админки."
      };

      const message = messages[error.message] || "Внутренняя ошибка сервера.";

      return response(
        { success: false, message },
        error.message === "OWNER_ONLY" ? 403 : 400,
        origin
      );
    }
  }
};

