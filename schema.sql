
-- THE MINE: Supabase database schema
-- PostgreSQL / Supabase

create extension if not exists pgcrypto;

-- =========================================
-- 1. PLAYERS
-- =========================================

create table if not exists public.players (
    telegram_id bigint primary key,
    username text,
    display_name text not null default 'Miner',

    coins bigint not null default 0 check (coins >= 0),

    stone integer not null default 0 check (stone >= 0),
    coal integer not null default 0 check (coal >= 0),
    iron integer not null default 0 check (iron >= 0),
    gold integer not null default 0 check (gold >= 0),
    diamond integer not null default 0 check (diamond >= 0),
    rainbow_ore integer not null default 0 check (rainbow_ore >= 0),

    last_mine_at timestamptz,
    last_monster_hit_at timestamptz,

    banned_until timestamptz,

    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

-- =========================================
-- 2. GAME SETTINGS
-- =========================================

create table if not exists public.game_settings (
    setting_key text primary key,
    setting_value jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now()
);

insert into public.game_settings (setting_key, setting_value)
values
    ('update_text', '{"text":"Обновление скоро!"}'::jsonb),
    ('global_multiplier', '{"value":1}'::jsonb)
on conflict (setting_key) do nothing;

-- =========================================
-- 3. EVENTS
-- =========================================

create table if not exists public.game_events (
    id uuid primary key default gen_random_uuid(),

    event_key text not null unique,
    event_name text not null,

    active boolean not null default false,

    starts_at timestamptz,
    ends_at timestamptz,

    config jsonb not null default '{}'::jsonb,

    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),

    constraint valid_event_dates
        check (
            ends_at is null
            or starts_at is null
            or ends_at > starts_at
        )
);

-- =========================================
-- 4. GLOBAL MONSTER
-- =========================================

create table if not exists public.monster_state (
    id smallint primary key default 1 check (id = 1),

    active boolean not null default false,

    hp integer not null default 25 check (hp >= 0),
    max_hp integer not null default 25 check (max_hp > 0),

    defeated_at timestamptz,
    updated_at timestamptz not null default now()
);

insert into public.monster_state (id, active, hp, max_hp)
values (1, false, 25, 25)
on conflict (id) do nothing;

-- =========================================
-- 5. PROMO CODES
-- =========================================

create table if not exists public.promo_codes (
    id uuid primary key default gen_random_uuid(),

    code text not null unique,

    reward_type text not null
        check (
            reward_type in (
                'coins',
                'stone',
                'coal',
                'iron',
                'gold',
                'diamond',
                'rainbow_ore'
            )
        ),

    reward_amount integer not null
        check (reward_amount > 0),

    max_uses integer not null
        check (max_uses > 0),

    uses integer not null default 0
        check (uses >= 0 and uses <= max_uses),

    active boolean not null default true,

    expires_at timestamptz,

    created_by bigint not null,

    created_at timestamptz not null default now()
);

create index if not exists promo_codes_active_idx
    on public.promo_codes (active, expires_at);

-- =========================================
-- 6. PROMO REDEMPTIONS
-- =========================================

create table if not exists public.promo_redemptions (
    id uuid primary key default gen_random_uuid(),

    promo_id uuid not null
        references public.promo_codes(id) on delete restrict,

    telegram_id bigint not null
        references public.players(telegram_id) on delete restrict,

    reward_type text not null,
    reward_amount integer not null,

    redeemed_at timestamptz not null default now(),

    -- One player can redeem a particular code only once.
    unique (promo_id, telegram_id)
);

create index if not exists promo_redemptions_player_idx
    on public.promo_redemptions (telegram_id);

-- =========================================
-- 7. PROMO REDEMPTION FUNCTION
-- =========================================

create or replace function public.redeem_promo_code(
    p_telegram_id bigint,
    p_code text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_promo public.promo_codes%rowtype;
    v_code text;
begin
    v_code := upper(trim(p_code));

    if p_telegram_id is null or p_telegram_id <= 0 then
        return jsonb_build_object(
            'success', false,
            'message', 'invalid_player'
        );
    end if;

    if v_code is null or v_code = '' then
        return jsonb_build_object(
            'success', false,
            'message', 'empty_code'
        );
    end if;

    -- Lock the promo row so simultaneous requests
    -- cannot exceed its activation limit.
    select *
    into v_promo
    from public.promo_codes
    where code = v_code
    for update;

    if not found then
        return jsonb_build_object(
            'success', false,
            'message', 'invalid_code'
        );
    end if;

    if not v_promo.active then
        return jsonb_build_object(
            'success', false,
            'message', 'inactive_code'
        );
    end if;

    if v_promo.expires_at is not null
       and v_promo.expires_at <= now() then
        return jsonb_build_object(
            'success', false,
            'message', 'expired_code'
        );
    end if;

    if v_promo.uses >= v_promo.max_uses then
        return jsonb_build_object(
            'success', false,
            'message', 'limit_reached'
        );
    end if;

    -- Lock the player row.
    perform 1
    from public.players
    where telegram_id = p_telegram_id
    for update;

    if not found then
        return jsonb_build_object(
            'success', false,
            'message', 'player_not_found'
        );
    end if;

    -- Check whether this player already redeemed this code.
    if exists (
        select 1
        from public.promo_redemptions
        where promo_id = v_promo.id
          and telegram_id = p_telegram_id
    ) then
        return jsonb_build_object(
            'success', false,
            'message', 'already_redeemed'
        );
    end if;

    -- Record redemption. The unique constraint is
    -- an additional protection against duplicate claims.
    insert into public.promo_redemptions (
        promo_id,
        telegram_id,
        reward_type,
        reward_amount
    )
    values (
        v_promo.id,
        p_telegram_id,
        v_promo.reward_type,
        v_promo.reward_amount
    );

    -- Grant the reward on the database side.
    update public.players
    set
        coins = coins + case
            when v_promo.reward_type = 'coins'
            then v_promo.reward_amount else 0 end,

        stone = stone + case
            when v_promo.reward_type = 'stone'
            then v_promo.reward_amount else 0 end,

        coal = coal + case
            when v_promo.reward_type = 'coal'
            then v_promo.reward_amount else 0 end,

        iron = iron + case
            when v_promo.reward_type = 'iron'
            then v_promo.reward_amount else 0 end,

        gold = gold + case
            when v_promo.reward_type = 'gold'
            then v_promo.reward_amount else 0 end,

        diamond = diamond + case
            when v_promo.reward_type = 'diamond'
            then v_promo.reward_amount else 0 end,

        rainbow_ore = rainbow_ore + case
            when v_promo.reward_type = 'rainbow_ore'
            then v_promo.reward_amount else 0 end,

        updated_at = now()
    where telegram_id = p_telegram_id;

    update public.promo_codes
    set uses = uses + 1
    where id = v_promo.id;

    return jsonb_build_object(
        'success', true,
        'message', 'redeemed',
        'reward_type', v_promo.reward_type,
        'reward_amount', v_promo.reward_amount
    );
end;
$$;

-- =========================================
-- 8. SECURITY
-- =========================================

alter table public.players enable row level security;
alter table public.game_settings enable row level security;
alter table public.game_events enable row level security;
alter table public.monster_state enable row level security;
alter table public.promo_codes enable row level security;
alter table public.promo_redemptions enable row level security;

-- Do not allow ordinary clients to access these tables directly.
revoke all on public.players from anon, authenticated;
revoke all on public.game_settings from anon, authenticated;
revoke all on public.game_events from anon, authenticated;
revoke all on public.monster_state from anon, authenticated;
revoke all on public.promo_codes from anon, authenticated;
revoke all on public.promo_redemptions from anon, authenticated;

-- Only the backend service role may execute the redemption function.
revoke all on function public.redeem_promo_code(bigint, text)
    from public, anon, authenticated;

grant execute on function public.redeem_promo_code(bigint, text)
    to service_role;

-- End of THE MINE schema

