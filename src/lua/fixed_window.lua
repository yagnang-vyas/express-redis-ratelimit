-- Fixed window. KEYS[1] = hash {w = window index, c = units used}.
-- ARGV: limit, windowMs, cost.
-- Returns {allowed, remaining, resetMs, retryAfterMs}. See SPEC.md section 2.1.
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
if not limit or not window or not cost or limit < 1 or window < 1 or cost < 1 or cost > limit then
  return redis.error_reply('ERR invalid arguments')
end

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local index = math.floor(now / window)
local until_end = (index + 1) * window - now

local used = 0
local stored = redis.call('HMGET', KEYS[1], 'w', 'c')
if stored[1] and tonumber(stored[1]) == index then
  used = tonumber(stored[2])
end

if used + cost <= limit then
  local c = used + cost
  redis.call('HSET', KEYS[1], 'w', string.format('%.0f', index), 'c', string.format('%.0f', c))
  redis.call('PEXPIRE', KEYS[1], string.format('%.0f', until_end))
  return {1, limit - c, until_end, 0}
end
return {0, limit - used, until_end, until_end}
