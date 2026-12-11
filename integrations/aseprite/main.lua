-- Lowpoly Modler live texture link (development preview).
--
-- This extension implements the public Lowpoly external-texture protocol v1
-- (docs/external-texture-protocol.md): hello/welcome/seed/ready, frame +
-- frame-ack, status and disconnect. Aseprite-specific document, layer and
-- frame handling stays in this file; the wire messages are the shared ones.
--
-- The Modler desktop backend owns the loopback WebSocket listener and pairing
-- token. This extension is a client: it opens one sprite from the seeded page,
-- watches completed changes, composites frame 1, and returns compact RGBA
-- bytes. Production commands never save, export or run arbitrary Lua from the
-- socket; Save As stays a normal user action. Harness-only commands are gated
-- behind LOWPOLY_MODLER_HARNESS=1.
--
-- Aseprite 1.3.x json.decode returns a JsonObj userdata, so protocol fields are
-- read through guarded accessors.

local SUPPORTED_VERSIONS = { 1 }
local EXTENSION_VERSION = "0.2.0"
local MAX_SEED_BYTES = 64 * 1024 * 1024
local MAX_DIMENSION = 8192
local COMPOSITE_DEBOUNCE_SECONDS = 0.05

local state = nil
local stop_link
local schedule_retry
local maybe_test_stroke

local function parse_connection_code(code)
  local value = tostring(code or ""):gsub("%s+", "")
  local port, token = value:match("^[Ll][Pp][Mm]1:(%d+):([0-9a-fA-F]+)$")
  if port ~= nil and token ~= nil then
    return "ws://127.0.0.1:" .. port .. "/lowpoly-texture/v1", token
  end
  local url = value:match("^(ws://127%.0%.0%.1:%d+/lowpoly%-texture/v1)$")
  if url ~= nil then
    return url, nil
  end
  return nil, nil
end

local function env(name)
  local ok, value = pcall(function()
    return os.getenv(name)
  end)
  if ok and type(value) == "string" and value ~= "" then
    return value
  end
  return nil
end

local function log(message)
  -- In the GUI, print opens Aseprite's Console and takes focus from the sprite.
  if state ~= nil and state.harness then
    print("[lowpoly-modler] " .. tostring(message))
  end
  local path = env("LOWPOLY_MODLER_DEBUG_LOG")
  if path == nil then
    return
  end
  pcall(function()
    local handle = io.open(path, "a")
    if handle ~= nil then
      handle:write(os.date("!%H:%M:%S") .. " " .. tostring(message) .. "\n")
      handle:close()
    end
  end)
end

local function notify_user(message)
  log("notify: " .. tostring(message))
  if env("LOWPOLY_MODLER_TEST_NO_ALERT") == "1" then
    return
  end
  if app == nil or app.isUIAvailable ~= true then
    return
  end
  pcall(function()
    app.alert({ title = "Lowpoly Modler", text = tostring(message) })
  end)
end

local function json_field(value, key)
  local kind = type(value)
  if kind ~= "table" and kind ~= "userdata" then
    return nil
  end
  local ok, field = pcall(function()
    return value[key]
  end)
  if not ok then
    return nil
  end
  return field
end

local function send_text(payload)
  if state == nil or state.ws == nil then
    return false
  end
  local encodedOk, encoded = pcall(json.encode, payload)
  if not encodedOk then
    log("JSON encode failed: " .. tostring(encoded))
    return false
  end
  local sent, failure = pcall(function()
    state.ws:sendText(encoded)
  end)
  if not sent then
    log("sendText failed: " .. tostring(failure))
    return false
  end
  return true
end

local function send_error(code, message)
  log("sending error " .. tostring(code) .. ": " .. tostring(message))
  send_text({
    type = "error",
    code = code,
    message = message,
    extensionVersion = EXTENSION_VERSION,
    asepriteVersion = tostring(app.version),
  })
end

local function document_id(sprite)
  local ok, id = pcall(function()
    return sprite.id
  end)
  if ok then
    return id
  end
  return nil
end

-- Build a padded RGBA byte string for Image.bytes. Row stride can exceed the
-- visible width, so insert zero padding instead of assuming a compact buffer.
local function padded_rgba(data, width, height, rowStride)
  local compact = width * 4
  if rowStride == compact then
    return data
  end
  local rows = {}
  for y = 0, height - 1 do
    local start = y * compact + 1
    rows[#rows + 1] = string.sub(data, start, start + compact - 1)
    rows[#rows + 1] = string.rep("\0", rowStride - compact)
  end
  return table.concat(rows)
end

local function compact_rgba(image)
  local width = image.width
  local height = image.height
  local stride = image.rowStride
  local bytes = image.bytes
  local compact = width * 4
  if stride == compact then
    return bytes
  end
  local rows = {}
  for y = 0, height - 1 do
    local start = y * stride + 1
    rows[#rows + 1] = string.sub(bytes, start, start + compact - 1)
  end
  return table.concat(rows)
end

local function checksum32(bytes)
  local hash = 2166136261
  for i = 1, #bytes do
    hash = (hash ~ string.byte(bytes, i)) * 16777619
    hash = hash & 0xffffffff
  end
  return hash
end

local function new_sprite_document(width, height)
  local before = app.sprite and document_id(app.sprite) or nil
  local ok, created = pcall(function()
    return app.command.NewFile({
      ui = false,
      width = width,
      height = height,
      colorMode = ColorMode.RGB,
    })
  end)
  local sprite = app.sprite
  if
    ok
    and created ~= false
    and sprite ~= nil
    and document_id(sprite) ~= before
    and sprite.width == width
    and sprite.height == height
  then
    return sprite
  end

  -- Fallback for builds where the NewFile parameters change: write the seed as
  -- a PNG into a harness-provided directory and open it as a normal document.
  -- This path only runs when NewFile cannot produce the exact requested size.
  local dir = env("LOWPOLY_MODLER_TEMP_DIR") or app.fs.tempPath
  local filename = app.fs.joinPath(dir, "lowpoly-modler-seed-" ..
    tostring(os.time()) .. "-" .. tostring(math.random(100000, 999999)) .. ".png")
  local seedSprite = Sprite(width, height, ColorMode.RGB)
  local layer = seedSprite:newLayer()
  layer.name = "Lowpoly Texture"
  local image = Image(width, height, ColorMode.RGB)
  seedSprite:newCel(layer, 1, image)
  seedSprite:saveAs(filename)
  local opened = app.open(filename)
  if opened == nil or opened.width ~= width or opened.height ~= height then
    error("could not create a sprite document at the linked size")
  end
  state.seedTempFile = filename
  return opened
end

local function active_layer(sprite)
  local layer = app.layer
  if layer ~= nil and layer.sprite == sprite then
    return layer
  end
  return sprite.layers[#sprite.layers]
end

local function set_cel_bytes(sprite, bytes, width, height)
  local layer = nil
  for _, candidate in ipairs(sprite.layers) do
    if not candidate.isGroup then
      layer = candidate
      break
    end
  end
  if layer == nil then
    error("sprite has no image layer")
  end
  layer.name = "Lowpoly Texture"

  local cel = nil
  for _, candidate in ipairs(sprite.cels) do
    if candidate.layer == layer then
      cel = candidate
      break
    end
  end
  if cel == nil then
    cel = sprite:newCel(layer, 1)
  end

  local image = cel.image
  if image == nil or image.width ~= width or image.height ~= height then
    image = Image(width, height, ColorMode.RGB)
    cel.image = image
  end
  image.bytes = padded_rgba(bytes, width, height, image.rowStride)
  app.refresh()
end

local function detach_listeners()
  if state == nil or state.sprite == nil then
    return
  end
  for _, entry in ipairs(state.listeners or {}) do
    pcall(function()
      state.sprite.events:off(entry)
    end)
  end
  state.listeners = {}
end

local function sprite_open(sprite)
  if sprite == nil then
    return false
  end
  local wanted = document_id(sprite)
  if wanted == nil then
    return false
  end
  for _, candidate in ipairs(app.sprites or {}) do
    if document_id(candidate) == wanted then
      return candidate
    end
  end
  return false
end

local function undo_steps(sprite)
  local okHistory, history = pcall(function()
    return sprite.undoHistory
  end)
  if not okHistory or history == nil then
    return nil, nil
  end
  local okUndo, undo = pcall(function()
    return history.undoSteps
  end)
  local okRedo, redo = pcall(function()
    return history.redoSteps
  end)
  return okUndo and undo or nil, okRedo and redo or nil
end

local function cancel_composite_timer()
  if state ~= nil and state.compositeTimer ~= nil then
    pcall(function()
      state.compositeTimer:stop()
    end)
    state.compositeTimer = nil
  end
  if state ~= nil then
    state.pendingReason = nil
    state.changedAt = nil
  end
end

local function remove_seed_temp_file()
  if state == nil or state.seedTempFile == nil then
    return
  end
  local filename = state.seedTempFile
  state.seedTempFile = nil
  pcall(function()
    os.remove(filename)
  end)
end

local function stop_timer_field(target, key)
  if target == nil then
    return
  end
  local timer = target[key]
  if timer ~= nil then
    target[key] = nil
    pcall(function()
      timer:stop()
    end)
  end
end

local function stop_test_timers()
  if state == nil then
    return
  end
  stop_timer_field(state, "testCodeTimer")
  stop_timer_field(state, "testStrokeTimer")
end

local function abandon_state(previous)
  if previous == nil then
    return
  end
  previous.stopped = true
  previous.closing = true
  for _, key in ipairs({
    "compositeTimer",
    "pollTimer",
    "testCodeTimer",
    "testStrokeTimer",
  }) do
    stop_timer_field(previous, key)
  end
  if previous.ws ~= nil then
    local ws = previous.ws
    previous.ws = nil
    pcall(function()
      ws:close()
    end)
  end
  if previous.seedTempFile ~= nil then
    local filename = previous.seedTempFile
    previous.seedTempFile = nil
    pcall(function()
      os.remove(filename)
    end)
  end
end

local function composite_now(reason)
  if state == nil or state.sprite == nil or state.seeding or state.paused then
    return
  end
  local sprite = state.sprite
  if not sprite_open(sprite) then
    stop_link("sprite-closed")
    return
  end
  if sprite.width ~= state.width or sprite.height ~= state.height then
    if state.sessionId ~= nil then
      send_text({
        type = "pause",
        sessionId = state.sessionId,
        reason = "canvas-size-changed",
      })
    end
    stop_link(
      "wrong-dimensions",
      "The Aseprite sprite is no longer " .. tostring(state.width) .. " x " ..
        tostring(state.height) .. "; the link stopped.",
      { silent = true }
    )
    return
  end
  if state.inFlightSeq ~= nil then
    state.unsent = true
    state.unsentReason = reason or "change"
    return
  end
  local minIntervalMs = state.minFrameIntervalMs or 100
  if state.lastSentAt ~= nil then
    local elapsedMs = (os.clock() - state.lastSentAt) * 1000
    if elapsedMs < minIntervalMs then
      state.unsent = true
      state.unsentReason = reason or "change"
      schedule_retry(math.max(0.01, (minIntervalMs - elapsedMs) / 1000))
      return
    end
  end

  log("composite start (" .. tostring(reason) .. ")")
  local started = os.clock()
  local ok, bytesOrError = pcall(function()
    local out = Image(sprite.width, sprite.height, ColorMode.RGB)
    out:drawSprite(sprite, 1)
    return compact_rgba(out)
  end)
  if not ok then
    log("composite failed: " .. tostring(bytesOrError))
    stop_link("composite-failed", "Aseprite could not composite the linked sprite.")
    return
  end
  local bytes = bytesOrError
  local encodeMs = (os.clock() - started) * 1000
  local expected = sprite.width * sprite.height * 4
  if #bytes ~= expected then
    stop_link(
      "invalid-composite",
      "The composited Aseprite image size does not match the linked texture."
    )
    return
  end

  state.seq = state.seq + 1
  local seq = state.seq
  local changedAt = state.changedAt or os.clock()
  local settleMs = (os.clock() - changedAt) * 1000
  state.inFlightSeq = seq
  state.unsent = false
  state.unsentReason = nil
  local undoCount, redoCount = undo_steps(sprite)
  send_text({
    type = "frame",
    sessionId = state.sessionId,
    seq = seq,
    width = sprite.width,
    height = sprite.height,
    byteLength = #bytes,
    rowStride = sprite.width * 4,
    checksum = checksum32(bytes),
    reason = reason or "change",
    undoSteps = undoCount,
    redoSteps = redoCount,
    composeMs = encodeMs,
    settleMs = settleMs,
    observedAt = os.time(),
  })
  local sent, failure = pcall(function()
    state.ws:sendBinary(bytes)
  end)
  if not sent then
    log("sendBinary failed: " .. tostring(failure))
    stop_link("send-failed", "Could not send the Aseprite composite to Lowpoly Modler.")
    return
  end
  state.lastSentAt = os.clock()
  log("composite sent seq=" .. tostring(seq) .. " bytes=" .. tostring(#bytes) .. " checksum=" .. tostring(checksum32(bytes)))
end

schedule_retry = function(delaySeconds)
  if state == nil or state.paused or state.compositeTimer ~= nil then
    return
  end
  local ok, timer = pcall(Timer, {
    interval = delaySeconds,
    ontick = function()
      if state == nil then
        return
      end
      if state.compositeTimer ~= nil then
        pcall(function()
          state.compositeTimer:stop()
        end)
        state.compositeTimer = nil
      end
      local reasonNow = state.unsentReason or "change"
      state.pendingReason = reasonNow
      composite_now(reasonNow)
    end,
  })
  if ok then
    state.compositeTimer = timer
    pcall(function()
      timer:start()
    end)
  end
end

local function schedule_composite(reason)
  if state == nil or state.paused then
    return
  end
  if state.inFlightSeq ~= nil then
    state.unsent = true
    state.unsentReason = reason or state.unsentReason or "change"
    return
  end
  state.changedAt = state.changedAt or os.clock()
  state.pendingReason = reason or state.pendingReason or "change"
  if state.compositeTimer ~= nil then
    return
  end
  local ok, timer = pcall(Timer, {
    interval = COMPOSITE_DEBOUNCE_SECONDS,
    ontick = function()
      if state == nil then
        return
      end
      if state.compositeTimer ~= nil then
        pcall(function()
          state.compositeTimer:stop()
        end)
        state.compositeTimer = nil
      end
      local reasonNow = state.pendingReason or "change"
      state.pendingReason = nil
      state.changedAt = nil
      composite_now(reasonNow)
    end,
  })
  if not ok then
    state.changedAt = nil
    composite_now("change")
    return
  end
  state.compositeTimer = timer
  local started, failure = pcall(function()
    timer:start()
  end)
  if not started then
    state.compositeTimer = nil
    state.changedAt = nil
    log("debounce timer failed: " .. tostring(failure))
    composite_now("change")
  end
end

local function layer_signature(sprite)
  local parts = {}
  for _, layer in ipairs(sprite.layers) do
    parts[#parts + 1] = tostring(layer.isVisible) .. ":" .. tostring(layer.opacity or 255)
  end
  for _, cel in ipairs(sprite.cels) do
    if cel.image ~= nil then
      parts[#parts + 1] = tostring(cel.image.version)
    end
  end
  return table.concat(parts, "|")
end

-- Aseprite 1.3.6 predates dedicated layervisibility/layeropacity events. Poll
-- a cheap signature so the extension still reports those composites on older
-- supported builds; newer builds also attach the dedicated events above.
local function start_poll(sprite)
  if state.pollTimer ~= nil then
    return
  end
  state.pollSignature = layer_signature(sprite)
  local ok, timer = pcall(Timer, {
    interval = 0.1,
    ontick = function()
      if state == nil or state.stopped or state.sprite ~= sprite then
        return
      end
      if not sprite_open(sprite) then
        stop_link("sprite-closed")
        return
      end
      if state.seeding then
        return
      end
      local okSig, signature = pcall(layer_signature, sprite)
      if not okSig then
        return
      end
      if signature ~= state.pollSignature then
        state.pollSignature = signature
        schedule_composite("poll")
      end
    end,
  })
  if ok then
    state.pollTimer = timer
    pcall(function()
      timer:start()
    end)
  end
end

local function stop_poll()
  if state ~= nil and state.pollTimer ~= nil then
    pcall(function()
      state.pollTimer:stop()
    end)
    state.pollTimer = nil
  end
end

-- Stop the link while preserving any sprite the user is editing. Fatal path:
-- detach events, timers, credentials and the socket; the sprite stays open so
-- it can still be saved with Save As. A new pairing starts from a clean state.
stop_link = function(reason, message, options)
  if state == nil or state.closing then
    return
  end
  options = options or {}
  state.closing = true
  local sprite = state.sprite
  local docId = sprite ~= nil and document_id(sprite) or nil
  if docId == nil then
    docId = state.closedDocumentId
  end
  state.closedDocumentId = nil
  if state.ws ~= nil and not options.silent and state.sessionId ~= nil then
    send_text({
      type = "disconnect",
      sessionId = state.sessionId,
    })
  end
  detach_listeners()
  stop_poll()
  cancel_composite_timer()
  stop_test_timers()
  remove_seed_temp_file()
  if state.ws ~= nil then
    local ws = state.ws
    state.ws = nil
    pcall(function()
      ws:close()
    end)
  end
  state.connected = false
  state.paused = false
  state.sprite = nil
  state.seq = 0
  state.inFlightSeq = nil
  state.unsent = false
  state.unsentReason = nil
  state.expectedSeed = nil
  state.seeding = false
  state.token = nil
  state.url = nil
  state.sessionId = nil
  state.lastSentAt = nil
  state.pendingReason = nil
  state.changedAt = nil
  log("link stopped: " .. tostring(reason))
  if message ~= nil then
    notify_user(message)
  end
end

local function fail_link(code, message)
  if state ~= nil and state.harness then
    send_error(code, message)
  end
  log("link failure " .. tostring(code) .. ": " .. tostring(message))
  stop_link(code, message, { silent = true })
end

local function attach_listeners(sprite)
  detach_listeners()
  state.listeners = {}
  local function attach(name)
    local ok, listener = pcall(function()
      return sprite.events:on(name, function(ev)
        if state == nil or state.sprite ~= sprite then
          return
        end
        local fromUndo = false
        pcall(function()
          fromUndo = ev ~= nil and ev.fromUndo == true
        end)
        schedule_composite(name .. (fromUndo and ":undo" or ""))
      end)
    end)
    if ok and listener ~= nil then
      state.listeners[#state.listeners + 1] = listener
      return true
    end
    return false
  end

  state.changeAttached = attach("change")
  state.layerVisibilityAttached = attach("layervisibility")
  state.layerOpacityAttached = attach("layeropacity")
end

local function welcome_seed(message)
  log("welcome_seed enter")
  local sessionId = json_field(message, "sessionId")
  local texture = json_field(message, "texture")
  local width = texture ~= nil and json_field(texture, "width") or nil
  local height = texture ~= nil and json_field(texture, "height") or nil
  local byteLength = texture ~= nil and json_field(texture, "byteLength") or nil
  local format = texture ~= nil and json_field(texture, "format") or nil
  if type(sessionId) ~= "string" or sessionId == "" then
    fail_link("bad-message", "Aseprite received welcome without a session id.")
    return
  end
  if format ~= nil and format ~= "rgba8-srgb-straight" then
    fail_link("bad-message", "Aseprite received an unsupported pixel format.")
    return
  end
  local limits = json_field(message, "limits")
  if limits ~= nil then
    local minInterval = json_field(limits, "minFrameIntervalMs")
    if type(minInterval) == "number" and minInterval >= 0 then
      state.minFrameIntervalMs = minInterval
    end
    local applyTimeout = json_field(limits, "applyTimeoutMs")
    if type(applyTimeout) == "number" and applyTimeout > 0 then
      state.applyTimeoutMs = applyTimeout
    end
  end
  state.sessionId = sessionId
  state.token = nil
  if type(width) ~= "number" or type(height) ~= "number" then
    fail_link("invalid-link", "Aseprite received link metadata without a size.")
    return
  end
  width = math.floor(width)
  height = math.floor(height)
  if width < 1 or height < 1 or width > MAX_DIMENSION or height > MAX_DIMENSION then
    fail_link("invalid-size", "Aseprite cannot link a sprite at that size.")
    return
  end
  local expected = width * height * 4
  if type(byteLength) ~= "number" or byteLength ~= expected then
    fail_link(
      "invalid-seed",
      "Aseprite received a seed byte length that does not match the linked size."
    )
    return
  end
  if expected > MAX_SEED_BYTES then
    fail_link("invalid-seed", "The linked texture is too large for this extension.")
    return
  end

  state.width = width
  state.height = height
  state.expectedSeed = expected
  state.seeding = true

  local ok, sprite = pcall(new_sprite_document, width, height)
  log("sprite create ok=" .. tostring(ok))
  if not ok then
    fail_link("sprite-create-failed", "Aseprite could not open the linked sprite.")
    return
  end
  if sprite.width ~= width or sprite.height ~= height then
    pcall(function()
      sprite:close()
    end)
    fail_link("invalid-size", "Aseprite opened a sprite at the wrong size.")
    return
  end
  state.sprite = sprite
  log(
    "created sprite document "
      .. tostring(document_id(sprite))
      .. " "
      .. tostring(sprite.width)
      .. "x"
      .. tostring(sprite.height)
  )
end

local function apply_seed(data)
  log("apply_seed enter len=" .. tostring(#data))
  if state == nil or state.expectedSeed == nil then
    return
  end
  if #data ~= state.expectedSeed then
    state.seeding = false
    state.expectedSeed = nil
    fail_link("wrong-seed-size", "Aseprite received the wrong number of seed bytes.")
    return
  end

  local sprite = state.sprite
  log("apply seed bytes " .. tostring(#data))
  local ok, failure = pcall(function()
    set_cel_bytes(sprite, data, state.width, state.height)
  end)
  log("set_cel_bytes ok=" .. tostring(ok) .. " " .. tostring(failure))
  state.seeding = false
  state.expectedSeed = nil
  if not ok then
    fail_link("seed-apply-failed", "Aseprite could not write the seeded texture.")
    return
  end

  remove_seed_temp_file()
  if app.isUIAvailable then
    -- Activation is best effort: a read-only or older app.sprite must not
    -- abort a link whose bytes are already in the document.
    pcall(function()
      app.sprite = sprite
    end)
  end
  local setupOk, setupFailure = pcall(function()
    attach_listeners(sprite)
    start_poll(sprite)
  end)
  if not setupOk then
    fail_link(
      "listener-failed",
      "Aseprite could not watch the seeded sprite; the link stopped."
    )
    return
  end
  state.seq = 0
  state.lastSentAt = nil
  send_text({
    type = "ready",
    sessionId = state.sessionId,
  })
  maybe_test_stroke()
  local okComposite, compositeError = pcall(schedule_composite, "seed")
  if not okComposite then
    fail_link("composite-crash", "Aseprite could not start compositing the linked sprite.")
    return
  end
end

local function describe_state()
  local sprite = state and state.sprite or nil
  if sprite == nil then
    local spriteIds = {}
    local sprites = {}
    for _, candidate in ipairs(app.sprites or {}) do
      local id = document_id(candidate)
      spriteIds[#spriteIds + 1] = id
      local filename = nil
      pcall(function()
        filename = candidate.filename
      end)
      sprites[#sprites + 1] = {
        id = id,
        width = candidate.width,
        height = candidate.height,
        filename = filename,
        isModified = candidate.isModified and true or false,
      }
    end
    return {
      type = "state",
      linked = false,
      harness = state ~= nil and state.harness or false,
      appSpriteId = app.sprite ~= nil and document_id(app.sprite) or nil,
      spriteIds = spriteIds,
      sprites = sprites,
      lastError = state ~= nil and state.lastError or nil,
    }
  end
  local layers = {}
  for index, layer in ipairs(sprite.layers) do
    layers[index] = {
      name = tostring(layer.name),
      visible = layer.isVisible and true or false,
      opacity = layer.opacity,
      isImage = layer.isImage and true or false,
    }
  end
  local spriteIds = {}
  local sprites = {}
  for _, candidate in ipairs(app.sprites or {}) do
    local id = document_id(candidate)
    spriteIds[#spriteIds + 1] = id
    local filename = nil
    pcall(function()
      filename = candidate.filename
    end)
    sprites[#sprites + 1] = {
      id = id,
      width = candidate.width,
      height = candidate.height,
      filename = filename,
      isModified = candidate.isModified and true or false,
    }
  end
  local undoCount, redoCount = undo_steps(sprite)
  return {
    type = "state",
    linked = true,
    harness = state.harness and true or false,
    documentId = document_id(sprite),
    appSpriteId = app.sprite ~= nil and document_id(app.sprite) or nil,
    spriteIds = spriteIds,
    sprites = sprites,
    width = sprite.width,
    height = sprite.height,
    colorMode = tostring(sprite.colorMode),
    layers = layers,
    undoSteps = undoCount,
    redoSteps = redoCount,
    seq = state.seq,
    sessionId = state.sessionId,
    inFlightSeq = state.inFlightSeq,
    unsent = state.unsent and true or false,
    seeding = state.seeding,
    paused = state.paused and true or false,
    hasCompositeTimer = state.compositeTimer ~= nil,
    hasPollTimer = state.pollTimer ~= nil,
    spriteOpen = sprite_open(sprite) and true or false,
    lastError = state.lastError,
  }
end

local function run_command(message)
  local name = json_field(message, "name")
  if name == "state" then
    send_text(describe_state())
    return
  end
  if state == nil or state.sprite == nil then
    send_error("not-linked", "no linked sprite")
    return
  end
  local sprite = state.sprite

  if not state.harness then
    send_error("unknown-command", "unsupported command")
    return
  end

  if name == "stroke" then
    local x1 = json_field(message, "x1")
    local y1 = json_field(message, "y1")
    local x2 = json_field(message, "x2")
    local y2 = json_field(message, "y2")
    local color = json_field(message, "color")
    if type(x1) ~= "number" or type(y1) ~= "number" or
       type(x2) ~= "number" or type(y2) ~= "number" then
      send_error("invalid-stroke", "stroke needs x1,y1,x2,y2")
      return
    end
    local rgba = { r = 255, g = 0, b = 255, a = 255 }
    if type(color) == "table" or type(color) == "userdata" then
      for _, key in ipairs({ "r", "g", "b", "a" }) do
        local value = json_field(color, key)
        if type(value) == "number" then
          rgba[key] = math.max(0, math.min(255, math.floor(value)))
        end
      end
    end
    local ok, failure = pcall(function()
      app.useTool({
        tool = "pencil",
        color = Color(rgba.r, rgba.g, rgba.b, rgba.a),
        layer = active_layer(sprite),
        frame = 1,
        points = { Point(x1, y1), Point(x2, y2) },
      })
    end)
    if not ok then
      send_error("stroke-failed", tostring(failure))
    else
      send_text({ type = "command-done", name = "stroke" })
    end
  elseif name == "undo" then
    app.undo()
    send_text({ type = "command-done", name = "undo" })
  elseif name == "redo" then
    app.redo()
    send_text({ type = "command-done", name = "redo" })
  elseif name == "layer-visibility" then
    local layer = active_layer(sprite)
    local visible = json_field(message, "visible")
    layer.isVisible = visible == true
    app.refresh()
    send_text({ type = "command-done", name = "layer-visibility" })
  elseif name == "layer-opacity" then
    local layer = active_layer(sprite)
    local opacity = json_field(message, "opacity")
    if type(opacity) ~= "number" then
      send_error("invalid-opacity", "opacity must be a number")
      return
    end
    layer.opacity = math.max(0, math.min(255, math.floor(opacity)))
    app.refresh()
    send_text({ type = "command-done", name = "layer-opacity" })
  elseif name == "save-as" then
    local filename = json_field(message, "filename")
    if type(filename) ~= "string" or filename == "" then
      send_error("invalid-filename", "save-as needs a filename")
      return
    end
    local ok, failure = pcall(function()
      sprite:saveAs(filename)
    end)
    if not ok then
      send_error("save-as-failed", tostring(failure))
    else
      send_text({
        type = "command-done",
        name = "save-as",
        documentId = document_id(sprite),
        filename = filename,
        isModified = sprite.isModified and true or false,
      })
    end
  elseif name == "new-unrelated" then
    local width = json_field(message, "width") or 16
    local height = json_field(message, "height") or 16
    local ok, created = pcall(function()
      return app.command.NewFile({
        ui = false,
        width = math.floor(width),
        height = math.floor(height),
        colorMode = ColorMode.RGB,
      })
    end)
    local other = app.sprite
    if not ok or created == false or other == nil or document_id(other) == document_id(sprite) then
      -- The new tab may be created without taking focus in some UI states.
      for _ = 1, math.max(1, #(app.sprites or {})) do
        if app.sprite ~= nil and document_id(app.sprite) ~= document_id(sprite) then
          break
        end
        pcall(function()
          app.command.GotoNextTab()
        end)
      end
      other = app.sprite
    end
    if not ok or created == false or other == nil or document_id(other) == document_id(sprite) then
      send_error("unrelated-create-failed", "could not open an unrelated document")
    else
      send_text({
        type = "command-done",
        name = "new-unrelated",
        documentId = document_id(other),
        width = other.width,
        height = other.height,
      })
    end
  elseif name == "next-tab" then
    local ok, failure = pcall(function()
      app.command.GotoNextTab()
    end)
    if not ok then
      send_error("tab-failed", tostring(failure))
    else
      send_text({
        type = "command-done",
        name = "next-tab",
        appSpriteId = app.sprite ~= nil and document_id(app.sprite) or nil,
      })
    end
  elseif name == "resize" then
    local width = json_field(message, "width")
    local height = json_field(message, "height")
    if type(width) ~= "number" or type(height) ~= "number" or width < 1 or height < 1 then
      send_error("invalid-size", "resize needs positive width and height")
      return
    end
    local ok, failure = pcall(function()
      sprite:resize(math.floor(width), math.floor(height))
    end)
    if not ok then
      send_error("resize-failed", tostring(failure))
    else
      send_text({ type = "command-done", name = "resize" })
    end
  elseif name == "close" then
    -- Simulate the user closing the linked tab. The poll timer notices the
    -- closed document, sends disconnected and tears the link down.
    local docId = document_id(sprite)
    state.closedDocumentId = docId
    sprite:close()
    send_text({ type = "command-done", name = "close", documentId = docId })
  else
    send_error("unknown-command", tostring(name))
  end
end

maybe_test_stroke = function()
  if state == nil or not state.harness then
    return
  end
  local spec = env("LOWPOLY_MODLER_TEST_STROKE")
  if spec == nil or app.isUIAvailable ~= true then
    return
  end
  if state.testStrokeScheduled then
    return
  end
  state.testStrokeScheduled = true
  local x1, y1, x2, y2 = spec:match("^(%d+),(%d+),(%d+),(%d+)$")
  if x1 == nil then
    log("ignored malformed LOWPOLY_MODLER_TEST_STROKE")
    return
  end
  local delayMs = tonumber(env("LOWPOLY_MODLER_TEST_STROKE_DELAY_MS") or "")
  if delayMs == nil or delayMs < 0 then
    delayMs = 400
  end
  local ok, timer = pcall(Timer, {
    interval = math.max(0.05, delayMs / 1000),
    ontick = function()
      if state ~= nil and state.testStrokeTimer ~= nil then
        pcall(function()
          state.testStrokeTimer:stop()
        end)
        state.testStrokeTimer = nil
      end
      if state == nil or state.sprite == nil then
        return
      end
      local started = os.clock()
      local before = nil
      pcall(function()
        local image = Image(state.sprite.width, state.sprite.height, ColorMode.RGB)
        image:drawSprite(state.sprite, 1)
        before = checksum32(compact_rgba(image))
      end)
      local drawn, failure = pcall(function()
        app.useTool({
          tool = "pencil",
          color = Color(255, 0, 255, 255),
          layer = active_layer(state.sprite),
          frame = 1,
          points = {
            Point(tonumber(x1), tonumber(y1)),
            Point(tonumber(x2), tonumber(y2)),
          },
        })
      end)
      log(
        "test stroke "
          .. (drawn and "drawn" or ("failed: " .. tostring(failure)))
          .. " in "
          .. tostring(math.floor((os.clock() - started) * 1000))
          .. "ms"
      )
      if drawn then
        pcall(function()
          local image = Image(state.sprite.width, state.sprite.height, ColorMode.RGB)
          image:drawSprite(state.sprite, 1)
          log(
            "test stroke checksum "
              .. tostring(before)
              .. " -> "
              .. tostring(checksum32(compact_rgba(image)))
          )
        end)
      end
    end,
  })
  if ok then
    state.testStrokeTimer = timer
    pcall(function()
      timer:start()
    end)
  end
end

local function handle_text(data)
  if type(data) ~= "string" or #data > 1024 * 1024 then
    return
  end
  local ok, message = pcall(json.decode, data)
  if not ok or message == nil then
    log("ignored malformed text frame")
    return
  end
  local messageType = json_field(message, "type")
  if type(messageType) ~= "string" then
    return
  end
  if messageType == "welcome" then
    welcome_seed(message)
  elseif messageType == "command" then
    run_command(message)
  elseif messageType == "status" then
    local statusState = json_field(message, "state")
    local statusReason = json_field(message, "reason")
    log("modler status " .. tostring(statusState) .. ": " .. tostring(statusReason or ""))
    if statusState == "paused" then
      state.paused = true
      cancel_composite_timer()
      state.inFlightSeq = nil
      state.unsent = false
      state.unsentReason = nil
    elseif statusState == "disconnected" then
      stop_link("modler-disconnected", nil, { silent = true })
    end
  elseif messageType == "error" then
    local code = tostring(json_field(message, "code") or "unknown")
    local description = tostring(json_field(message, "message") or "")
    state.lastError = code .. ": " .. description
    log("modler error " .. code .. ": " .. description)
    local recoverable =
      state.harness and (
        code == "unknown-command" or
        code == "invalid-stroke" or
        code == "invalid-opacity" or
        code == "invalid-filename"
      )
    if not recoverable then
      stop_link("modler-error:" .. code, "Aseprite link ended: " .. description, { silent = true })
    end
  elseif messageType == "frame-ack" then
    local ackSession = json_field(message, "sessionId")
    if ackSession ~= nil and ackSession ~= (state and state.sessionId or nil) then
      log("ignored frame-ack for a stale session")
      return
    end
    log("frame-ack outcome " .. tostring(json_field(message, "outcome") or ""))
    local ackSeq = json_field(message, "seq")
    if state ~= nil and type(ackSeq) == "number" and ackSeq == state.inFlightSeq then
      state.inFlightSeq = nil
      if state.unsent and not state.paused then
        state.unsent = false
        schedule_composite(state.unsentReason or "coalesced")
        state.unsentReason = nil
      end
    end
  else
    log("ignored unknown message type " .. tostring(messageType))
  end
end

local function dispatch_message(messageType, data, errorMessage)
  if state == nil or state.stopped or state.closing then
    return
  end
  log("receive type=" .. tostring(messageType))
  if messageType == WebSocketMessageType.OPEN then
    state.connected = true
    local hello = {
      type = "hello",
      versions = SUPPORTED_VERSIONS,
      client = {
        id = "aseprite-lowpoly-extension",
        name = "Aseprite",
        version = EXTENSION_VERSION,
      },
    }
    if state.token ~= nil then
      hello.token = state.token
    end
    send_text(hello)
  elseif messageType == WebSocketMessageType.TEXT then
    log("text frame " .. tostring(#data))
    handle_text(data)
  elseif messageType == WebSocketMessageType.BINARY then
    log("binary frame " .. tostring(#data))
    apply_seed(data)
  elseif messageType == WebSocketMessageType.ERROR then
    state.connected = false
    local detail = tostring(errorMessage or "connection error")
    log("connection error: " .. detail)
    notify_user("Aseprite could not connect to Lowpoly Modler: " .. detail)
    stop_link("connection-error")
  elseif messageType == WebSocketMessageType.CLOSE then
    state.connected = false
    log("connection closed")
    stop_link("connection-closed")
  end
end

local function on_receive(messageType, data, errorMessage)
  local ok, failure = pcall(dispatch_message, messageType, data, errorMessage)
  if not ok then
    log("handler error: " .. tostring(failure))
    if state ~= nil and state.harness then
      send_text({
        type = "error",
        code = "handler-error",
        message = tostring(failure),
      })
    elseif state ~= nil then
      stop_link("handler-error", "Aseprite link ended after a handler error.", { silent = true })
    end
  end
end

local function teardown()
  if state == nil then
    return
  end
  state.stopped = true
  state.closing = true
  detach_listeners()
  stop_poll()
  cancel_composite_timer()
  stop_test_timers()
  if state.ws ~= nil then
    local ws = state.ws
    state.ws = nil
    pcall(function()
      ws:close()
    end)
  end
  remove_seed_temp_file()
  state.sprite = nil
  state.token = nil
  state.url = nil
end

local function start_socket(url, token)
  if state == nil then
    return false
  end
  stop_link("reconnect")
  state.closing = false
  state.stopped = false
  state.connected = false
  state.paused = false
  state.sprite = nil
  state.url = url
  state.token = token
  state.width = nil
  state.height = nil
  state.seq = 0
  state.inFlightSeq = nil
  state.unsent = false
  state.unsentReason = nil
  state.expectedSeed = nil
  state.seeding = false
  state.lastError = nil
  state.sessionId = nil
  state.minFrameIntervalMs = 100
  state.applyTimeoutMs = 15000
  state.lastSentAt = nil
  state.closedDocumentId = nil
  state.testStrokeScheduled = false
  state.helloAcked = false
  local wsOk, ws = pcall(WebSocket, {
    url = url,
    onreceive = on_receive,
    deflate = false,
    minreconnectwait = 1,
    maxreconnectwait = 5,
  })
  if not wsOk then
    log("could not create WebSocket: " .. tostring(ws))
    state.closing = true
    state.token = nil
    state.url = nil
    notify_user(
      "Aseprite blocked the Lowpoly Modler connection. Allow socket access and retry."
    )
    return false
  end
  state.ws = ws
  log("extension " .. EXTENSION_VERSION .. " connecting to " .. url)
  local connected, failure = pcall(function()
    ws:connect()
  end)
  if not connected then
    log("could not connect WebSocket: " .. tostring(failure))
    pcall(function()
      ws:close()
    end)
    state.ws = nil
    state.closing = true
    state.token = nil
    state.url = nil
    notify_user("Aseprite could not start the Lowpoly Modler connection. Retry the connection code.")
    return false
  end
  return true
end

local function connect_with_code(plugin, rawCode, quiet)
  local url, token = parse_connection_code(rawCode)
  if url == nil then
    if not quiet then
      app.alert("That connection code is not valid.")
    end
    return false
  end
  pcall(function()
    plugin.preferences.lastCode = rawCode
  end)
  local started = start_socket(url, token)
  if started and not quiet and app.isUIAvailable then
    pcall(function()
      app.tip("Connecting to Lowpoly Modler", 2)
    end)
  end
  return started
end

local function ask_connect(plugin)
  if not app.isUIAvailable then
    return
  end
  local dlg = Dialog({ title = "Connect to Lowpoly Modler" })
  if dlg == nil then
    return
  end
  local last = nil
  pcall(function()
    last = plugin.preferences.lastCode
  end)
  dlg:entry({
    id = "code",
    label = "Connection code",
    text = type(last) == "string" and last or "",
    focus = true,
  })
  dlg:button({ id = "connect", text = "Connect", focus = true })
  dlg:button({ id = "cancel", text = "Cancel" })
  dlg:show()
  local data = dlg.data
  if data.connect then
    connect_with_code(plugin, data.code, false)
  end
end

function init(plugin)
  if _G.lowpoly_modler_link ~= nil then
    abandon_state(_G.lowpoly_modler_link)
  end

  state = {
    plugin = plugin,
    url = nil,
    token = nil,
    ws = nil,
    timer = nil,
    connected = false,
    stopped = false,
    closing = false,
    paused = false,
    sprite = nil,
    listeners = {},
    seq = 0,
    inFlightSeq = nil,
    unsent = false,
    unsentReason = nil,
    expectedSeed = nil,
    seeding = false,
    seedTempFile = nil,
    harness = env("LOWPOLY_MODLER_HARNESS") == "1",
    lastError = nil,
    testStrokeScheduled = false,
    helloAcked = false,
    sessionId = nil,
    minFrameIntervalMs = 100,
    applyTimeoutMs = 15000,
    lastSentAt = nil,
  }
  _G.lowpoly_modler_link = state

  plugin:newCommand({
    id = "LowpolyModlerConnect",
    title = "Connect to Lowpoly Modler",
    group = "file_scripts",
    onclick = function()
      ask_connect(plugin)
    end,
  })
  plugin:newCommand({
    id = "LowpolyModlerDisconnect",
    title = "Disconnect from Lowpoly Modler",
    group = "file_scripts",
    onclick = function()
      if state == nil then
        return
      end
      if state.ws ~= nil and state.sessionId ~= nil then
        send_text({ type = "disconnect", sessionId = state.sessionId })
      end
      stop_link("user-disconnect", nil, { silent = true })
      log("disconnected from Modler")
    end,
  })

  -- Test-only entry points. The shipped flow connects only after the user
  -- enters a connection code in the dialog above; typing is not simulated by
  -- production code. LOWPOLY_MODLER_TEST_CODE auto-submits the same parser for
  -- automation on hosts where UI scripting is unavailable.
  local testCode = env("LOWPOLY_MODLER_TEST_CODE")
  local explicitUrl = env("LOWPOLY_MODLER_WS_URL")
  if testCode ~= nil then
    log("harness auto-submitting connection code")
    local ok, timer = pcall(Timer, {
      interval = 0.5,
      ontick = function()
        if state == nil or state.testCodeTimer == nil then
          return
        end
        pcall(function()
          state.testCodeTimer:stop()
        end)
        state.testCodeTimer = nil
        connect_with_code(plugin, testCode, true)
      end,
    })
    if ok then
      state.testCodeTimer = timer
      pcall(function()
        timer:start()
      end)
    end
  elseif explicitUrl ~= nil then
    -- Legacy fixture endpoint. Kept only for local harnesses; it is not used
    -- by the installed user flow.
    log("harness using explicit endpoint")
    start_socket(explicitUrl, env("LOWPOLY_MODLER_TOKEN"))
  end
end

function exit(plugin)
  local current = _G.lowpoly_modler_link
  if current == nil then
    return
  end
  teardown()
  _G.lowpoly_modler_link = nil
  if state == current then
    state = nil
  end
  log("extension stopped")
end
