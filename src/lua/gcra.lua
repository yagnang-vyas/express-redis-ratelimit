-- GCRA in debt form. KEYS[1] = hash {d = debt in ticks of 1/limit ms, t = time of d in ms}.
-- ARGV: limit, windowMs, cost, burst.
-- Returns {allowed, remaining, resetMs, retryAfterMs}. See SPEC.md section 2.4.
-- A request adds cost * windowMs ticks; time drains `limit` ticks per ms; capacity is burst * windowMs.
local limit = tonumber(ARGV[1])
local W = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local burst = tonumber(ARGV[4])
if not limit or not W or not cost or not burst
    or limit < 1 or W < 1 or cost < 1 or burst < 1 or burst > limit or cost > burst then
  return redis.error_reply('ERR invalid arguments')
end

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local capacity = burst * W
local price = cost * W

local debt = 0
local stored = redis.call('HMGET', KEYS[1], 'd', 't')
if stored[1] then
  -- A clock that steps backwards never adds credit.
  local drained = math.max(0, now - tonumber(stored[2])) * limit
  local d = tonumber(stored[1])
  if drained < d then
    debt = d - drained
  end
end

if debt + price <= capacity then
  local next_debt = debt + price
  local reset = math.ceil(next_debt / limit)
  redis.call('HSET', KEYS[1], 'd', string.format('%.0f', next_debt), 't', string.format('%.0f', now))
  redis.call('PEXPIRE', KEYS[1], string.format('%.0f', math.max(1, reset)))
  return {1, math.floor((capacity - next_debt) / W), reset, 0}
end
return {
  0,
  math.floor((capacity - debt) / W),
  math.ceil(debt / limit),
  math.ceil((debt + price - capacity) / limit),
}
