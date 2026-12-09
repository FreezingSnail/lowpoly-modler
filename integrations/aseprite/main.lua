-- Lowpoly Modler live texture link (development preview).
--
-- The Modler desktop backend owns the loopback WebSocket listener and pairing
-- token. This extension is a client: it opens one sprite from the seeded page,
-- watches completed changes, composites frame 1, and returns compact RGBA
-- bytes. It never saves, exports or runs arbitrary Lua from the socket.
--
-- Aseprite 1.3.x json.decode returns a JsonObj userdata, so protocol fields are
-- read through guarded accessors.

local PROTOCOL = 1
local EXTENSION_VERSION = "0.1.0"
local MAX_SEED_BYTES = 64 * 1024 * 1024
local COMPOSITE_DEBOUNCE_SECONDS = 0.05

local state = nil

local function parse_connection_code(code)
  local value = tostring(code or ""):gsub("%s+", "")
  local port, token = value:match("^lpm1:(%d+):([0-9a-fA-F]+)$")
  if port ~= nil and token ~= nil then
    return "ws://127.0.0.1:" .. port .. "/texture", token
  end
  local url = value:match("^(ws://127%.0%.0%.1:%d+/texture)$")
  if url ~= nil then
    return url, nil
  end
  return nil, nil
end

local function log(message)
  print("[lowpoly-modler] " .. tostring(message))
  local okFile, file = pcall(function()
    local path = os.getenv("LOWPOLY_MODLER_DEBUG_LOG")
    if path == nil or path == "" then
      return nil
    end
    local handle = io.open(path, "a")
    if handle == nil then
      return nil
    end
    handle:write(os.date("!%H:%M:%S") .. " " .. tostring(message) .. "\n")
    handle:close()
    return true
  end)
  if not okFile then
    -- Logging must never fail the link.
  end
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
  if ok and created ~= false and sprite ~= nil and document_id(sprite) ~= before then
    return sprite
  end

  -- Fallback for builds where the NewFile parameters change: write the seed as
  -- a PNG into a harness-provided directory and open it as a normal document.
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
  if opened == nil then
    error("could not create a sprite document")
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

local function composite_now(reason)
  if state == nil or state.sprite == nil or state.seeding or state.paused then
    return
  end
  local sprite = state.sprite
  if not sprite_open(sprite) then
    send_text({ type = "disconnected", reason = "sprite-closed" })
    return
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
    send_error("composite-failed", tostring(bytesOrError))
    return
  end
  local bytes = bytesOrError
  local encodeMs = (os.clock() - started) * 1000
  local expected = sprite.width * sprite.height * 4
  if #bytes ~= expected then
    send_error("invalid-composite", "composite byte length " .. #bytes ..
      " does not match " .. expected)
    return
  end

  state.seq = state.seq + 1
  local seq = state.seq
  local changedAt = state.changedAt or os.clock()
  local settleMs = (os.clock() - changedAt) * 1000
  state.pendingFrame = seq
  local undoCount, redoCount = undo_steps(sprite)
  send_text({
    type = "frame",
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
    state.pendingFrame = nil
    log("sendBinary failed: " .. tostring(failure))
    send_error("send-failed", tostring(failure))
    return
  end
  log("composite sent seq=" .. tostring(seq) .. " bytes=" .. tostring(#bytes) .. " checksum=" .. tostring(checksum32(bytes)))
end

local function schedule_composite(reason)
  if state == nil or state.paused then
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
      if state == nil or state.stopped or state.sprite ~= sprite or state.seeding then
        return
      end
      if not sprite_open(sprite) then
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

local function link_seed(message)
  log("link_seed enter")
  local token = json_field(message, "token")
  local width = json_field(message, "width")
  local height = json_field(message, "height")
  local byteLength = json_field(message, "byteLength")
  if type(width) ~= "number" or type(height) ~= "number" then
    send_error("invalid-link", "link needs width and height")
    return
  end
  if width < 1 or height < 1 or width > 8192 or height > 8192 then
    send_error("invalid-size", "unsupported linked dimensions")
    return
  end
  local expected = width * height * 4
  if type(byteLength) ~= "number" or byteLength ~= expected or expected > MAX_SEED_BYTES then
    send_error("invalid-seed", "seed byte length must be " .. expected)
    return
  end

  state.token = type(token) == "string" and token or state.token
  state.width = width
  state.height = height
  state.expectedSeed = expected
  state.seeding = true

  local ok, sprite = pcall(new_sprite_document, width, height)
  log("sprite create ok=" .. tostring(ok))
  if not ok then
    state.seeding = false
    send_error("sprite-create-failed", tostring(sprite))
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
    send_error("wrong-seed-size", "received " .. #data .. " seed bytes, expected " ..
      state.expectedSeed)
    state.seeding = false
    state.expectedSeed = nil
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
    send_error("seed-apply-failed", tostring(failure))
    return
  end

  attach_listeners(sprite)
  start_poll(sprite)
  state.seq = 0
  send_text({
    type = "linked",
    token = state.token,
    documentId = document_id(sprite),
    width = sprite.width,
    height = sprite.height,
    colorMode = tostring(sprite.colorMode),
    layers = #sprite.layers,
    changeEvents = state.changeAttached,
    layerVisibilityEvents = state.layerVisibilityAttached,
    layerOpacityEvents = state.layerOpacityAttached,
    asepriteVersion = tostring(app.version),
    apiVersion = tostring(app.apiVersion),
  })
  local okComposite, compositeError = pcall(schedule_composite, "seed")  if not okComposite then
    send_error("composite-crash", tostring(compositeError))
  end
end

local function describe_state()
  local sprite = state and state.sprite or nil
  if sprite == nil then
    return { type = "state", linked = false }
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
  local undoCount, redoCount = undo_steps(sprite)
  return {
    type = "state",
    linked = true,
    token = state.token,
    documentId = document_id(sprite),
    width = sprite.width,
    height = sprite.height,
    colorMode = tostring(sprite.colorMode),
    layers = layers,
    undoSteps = undoCount,
    redoSteps = redoCount,
    seq = state.seq,
    seeding = state.seeding,
    hasCompositeTimer = state.compositeTimer ~= nil,
    hasPollTimer = state.pollTimer ~= nil,
    spriteOpen = sprite_open(sprite) and true or false,
  }
end

local function run_command(message)
  local name = json_field(message, "name")
  if state == nil or state.sprite == nil then
    send_error("not-linked", "no linked sprite")
    return
  end
  local sprite = state.sprite

  if name == "state" then
    send_text(describe_state())
  elseif name == "stroke" then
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
  elseif name == "close" then
    detach_listeners()
    stop_poll()
    local docId = document_id(sprite)
    sprite:close()
    state.sprite = nil
    state.seq = 0
    send_text({
      type = "disconnected",
      reason = "closed-by-harness",
      documentId = docId,
      tempFile = state.seedTempFile,
    })
    state.seedTempFile = nil
  else
    send_error("unknown-command", tostring(name))
  end
end

local function maybe_test_stroke()
  local spec = env("LOWPOLY_MODLER_TEST_STROKE")
  if spec == nil or state == nil or app.isUIAvailable ~= true then
    return
  end
  local x1, y1, x2, y2 = spec:match("^(%d+),(%d+),(%d+),(%d+)$")
  if x1 == nil then
    log("ignored malformed LOWPOLY_MODLER_TEST_STROKE")
    return
  end
  local ok, timer = pcall(Timer, {
    interval = 0.4,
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
  if messageType == "link" then
    link_seed(message)
  elseif messageType == "command" then
    run_command(message)
  elseif messageType == "hello-ack" or messageType == "hello_ack" then
    log("paired with Modler")
  elseif messageType == "linked-ack" then
    log("modler accepted linked sprite")
    maybe_test_stroke()
  elseif messageType == "paused" then
    state.paused = json_field(message, "paused") == true
    log("modler paused=" .. tostring(state.paused))
  elseif messageType == "disconnected" then
    state.paused = false
    log(
      "modler disconnected: "
        .. tostring(json_field(message, "reason") or "")
    )
  elseif messageType == "error" then
    log(
      "modler error "
        .. tostring(json_field(message, "code") or "unknown")
        .. ": "
        .. tostring(json_field(message, "message") or "")
    )
  elseif messageType == "frame-ack" then
    if state ~= nil then
      state.pendingFrame = nil
    end
  else
    log("ignored unknown message type " .. tostring(messageType))
  end
end

local function dispatch_message(messageType, data, errorMessage)
  if state == nil or state.stopped then
    return
  end
  log("receive type=" .. tostring(messageType))
  if messageType == WebSocketMessageType.OPEN then
    state.connected = true
    local hello = {
      type = "hello",
      protocol = PROTOCOL,
      extensionVersion = EXTENSION_VERSION,
      asepriteVersion = tostring(app.version),
      apiVersion = tostring(app.apiVersion),
      uiAvailable = app.isUIAvailable and true or false,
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
    log("connection error: " .. tostring(errorMessage or ""))
  elseif messageType == WebSocketMessageType.CLOSE then
    state.connected = false
    log("connection closed")
  end
end

local function on_receive(messageType, data, errorMessage)
  local ok, failure = pcall(dispatch_message, messageType, data, errorMessage)
  if not ok then
    log("handler error: " .. tostring(failure))
    send_text({
      type = "error",
      code = "handler-error",
      message = tostring(failure),
    })
  end
end

local function teardown()
  if state == nil then
    return
  end
  state.stopped = true
  detach_listeners()
  stop_poll()
  if state.compositeTimer ~= nil then
    pcall(function()
      state.compositeTimer:stop()
    end)
    state.compositeTimer = nil
  end
  if state.ws ~= nil then
    local ws = state.ws
    state.ws = nil
    pcall(function()
      ws:close()
    end)
  end
  if state.seedTempFile ~= nil then
    pcall(function()
      os.remove(state.seedTempFile)
    end)
    state.seedTempFile = nil
  end
end

local function close_socket()
  if state == nil then
    return
  end
  state.connected = false
  if state.compositeTimer ~= nil then
    pcall(function()
      state.compositeTimer:stop()
    end)
    state.compositeTimer = nil
  end
  stop_poll()
  detach_listeners()
  if state.ws ~= nil then
    local ws = state.ws
    state.ws = nil
    pcall(function()
      ws:close()
    end)
  end
end

local function start_socket(url, token)
  if state == nil then
    return
  end
  close_socket()
  state.url = url
  state.token = token
  state.paused = false
  state.stopped = false
  state.sprite = nil
  local wsOk, ws = pcall(WebSocket, {
    url = url,
    onreceive = on_receive,
    deflate = false,
    minreconnectwait = 1,
    maxreconnectwait = 5,
  })
  if not wsOk then
    log("could not create WebSocket: " .. tostring(ws))
    return
  end
  state.ws = ws
  log("extension " .. EXTENSION_VERSION .. " connecting to " .. url)
  local connected, failure = pcall(function()
    ws:connect()
  end)
  if not connected then
    log("could not connect WebSocket: " .. tostring(failure))
  end
end

local function ask_connect(plugin)
  if not app.isUIAvailable then
    return
  end
  local dlg = Dialog({ title = "Connect to Lowpoly Modler" })
  if dlg == nil then
    return
  end
  local last = plugin.preferences.lastCode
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
    local url, token = parse_connection_code(data.code)
    if url == nil then
      app.alert("That connection code is not valid.")
      return
    end
    plugin.preferences.lastCode = data.code
    start_socket(url, token)
  end
end

function init(plugin)
  if _G.lowpoly_modler_link ~= nil then
    local previous = _G.lowpoly_modler_link
    previous.stopped = true
    if previous.ws ~= nil then
      pcall(function()
        previous.ws:close()
      end)
    end
  end

  state = {
    plugin = plugin,
    url = env("LOWPOLY_MODLER_WS_URL") or "ws://127.0.0.1:47322/lowpoly-texture",
    token = env("LOWPOLY_MODLER_TOKEN"),
    ws = nil,
    timer = nil,
    connected = false,
    stopped = false,
    paused = false,
    sprite = nil,
    listeners = {},
    seq = 0,
    pendingFrame = nil,
    expectedSeed = nil,
    seeding = false,
    seedTempFile = nil,
  }
  _G.lowpoly_modler_link = state

  plugin:newCommand({
    id = "LowpolyModlerConnect",
    title = "Connect to Lowpoly Modler",
    group = "scripts_menu",
    onclick = function()
      ask_connect(plugin)
    end,
  })
  plugin:newCommand({
    id = "LowpolyModlerDisconnect",
    title = "Disconnect from Lowpoly Modler",
    group = "scripts_menu",
    onclick = function()
      if state == nil then
        return
      end
      send_text({ type = "disconnect" })
      close_socket()
      log("disconnected from Modler")
    end,
  })

  -- The proof harness and local tests pass an explicit endpoint. The shipped
  -- flow connects only after the user enters a connection code.
  local explicitUrl = env("LOWPOLY_MODLER_WS_URL")
  if explicitUrl ~= nil then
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
