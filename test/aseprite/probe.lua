-- Diagnostic for Aseprite sprite/composite API behavior. Run with:
--   aseprite -b --script test/aseprite/probe.lua
local function show(label, value)
  print("[probe] " .. label .. "=" .. tostring(value))
end

local standalone = Sprite(8, 8, ColorMode.RGB)
show("standalone.id", standalone.id)
show("app.sprites.before", #app.sprites)

local ok, created = pcall(function()
  return app.command.NewFile({
    ui = false,
    width = 8,
    height = 8,
    colorMode = ColorMode.RGB,
  })
end)
show("NewFile.ok", ok)
show("NewFile.result", created)
show("app.sprites.after", #app.sprites)
local sprite = app.sprite
show("app.sprite", sprite and sprite.id or "nil")
if sprite ~= nil then
  show("app.sprite.width", sprite.width)
  local outOk, out = pcall(function()
    local image = Image(sprite.width, sprite.height, ColorMode.RGB)
    image:drawSprite(sprite, 1)
    return image
  end)
  show("composite.ok", outOk)
  if outOk then
    show("composite.bytes", #out.bytes)
    show("composite.rowStride", out.rowStride)
  else
    show("composite.error", out)
  end
end

local newLayerOk, newLayer = pcall(function()
  return sprite:newLayer()
end)
show("newLayer.ok", newLayerOk)
if newLayerOk then
  show("newLayer.isImage", newLayer.isImage)
end
