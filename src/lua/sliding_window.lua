-- Sliding window counter. KEYS[1] = hash {w = window index, c = current count, p = previous count}.
-- ARGV: limit, windowMs, cost.
-- Returns {allowed, remaining, resetMs, retryAfterMs}. See SPEC.md section 2.3.
-- All comparisons are multiplied through by the window length so only integers are involved.
local limit = tonumber(ARGV[1])
local W = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
if not limit or not W or not cost or limit < 1 or W < 1 or cost < 1 or cost > limit then
  return redis.error_reply('ERR invalid arguments')
end

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local index = math.floor(now / W)
local until_end = (index + 1) * W - now

local p = 0
local c = 0
local stored = redis.call('HMGET', KEYS[1], 'w', 'c', 'p')
if stored[1] then
  local w = tonumber(stored[1])
  if w == index then
    c = tonumber(stored[2])
    p = tonumber(stored[3])
  elseif w == index - 1 then
    p = tonumber(stored[2])
  end
end

local weighted = p * until_end
local headroom = math.floor((limit * W - weighted) / W)

if weighted + (c + cost) * W <= limit * W then
  local c2 = c + cost
  redis.call('HSET', KEYS[1],
    'w', string.format('%.0f', index),
    'c', string.format('%.0f', c2),
    'p', string.format('%.0f', p))
  redis.call('PEXPIRE', KEYS[1], string.format('%.0f', 2 * W))
  return {1, math.max(0, headroom - c2), until_end + W, 0}
end

local room = limit - c - cost
local retry
if room >= 0 then
  -- p > 0 here, otherwise the request would have been admitted.
  retry = until_end - math.floor(room * W / p)
else
  -- Only the next window can admit it; there the current count becomes the previous one.
  retry = until_end + (W - math.floor((limit - cost) * W / c))
end
local reset = 0
if c > 0 then
  reset = until_end + W
elseif p > 0 then
  reset = until_end
end
return {0, math.max(0, headroom - c), reset, retry}
