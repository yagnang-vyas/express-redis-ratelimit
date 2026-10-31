-- Sliding log. KEYS[1] = sorted set, score = admission time (ms), one member per unit of cost.
-- ARGV: limit, windowMs, cost.
-- Returns {allowed, remaining, resetMs, retryAfterMs}. See SPEC.md section 2.2.
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
if not limit or not window or not cost or limit < 1 or window < 1 or cost < 1 or cost > limit then
  return redis.error_reply('ERR invalid arguments')
end

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local now_s = string.format('%.0f', now)

-- An entry is live while ts > now - window.
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', string.format('%.0f', now - window))
local count = redis.call('ZCARD', KEYS[1])

if count + cost <= limit then
  -- Members must be unique even for entries admitted in the same millisecond.
  local n = 0
  for _ = 1, cost do
    while redis.call('ZADD', KEYS[1], 'NX', now_s, now_s .. ':' .. string.format('%.0f', n)) == 0 do
      n = n + 1
    end
    n = n + 1
  end
  redis.call('PEXPIRE', KEYS[1], string.format('%.0f', window))
  return {1, limit - count - cost, window, 0}
end

local need = count + cost - limit
local unblock = tonumber(redis.call('ZRANGE', KEYS[1], need - 1, need - 1, 'WITHSCORES')[2])
local newest = tonumber(redis.call('ZRANGE', KEYS[1], -1, -1, 'WITHSCORES')[2])
return {0, limit - count, newest + window - now, unblock + window - now}
