extends SceneTree
## Directional-lighting probe (7t3.9): instantiate a staged GLB in an
## isolated scene (black ambient, one shadowless DirectionalLight3D,
## fixed orthographic camera), render one frame set, save a PNG, print
## one GODOT_LIT_JSON line. User args: <left|right|up|down> <glb> <png>.
## NOTE: needs a real rendering driver (windowed opengl3); the headless
## dummy RenderingServer produces no pixels and no marker.

const LIGHTS := {
	"left": Vector3(1, 0, -1),
	"right": Vector3(-1, 0, -1),
	"up": Vector3(0, -1, -1),
	"down": Vector3(0, 1, -1),
}

func _init() -> void:
	_run.call_deferred()

func _run() -> void:
	var args := OS.get_cmdline_user_args()
	var light_name := "left"
	var glb_name := "model.glb"
	var out_name := "captures/lit-left.png"
	if args.size() > 0:
		light_name = args[0]
	if args.size() > 1:
		glb_name = args[1]
	if args.size() > 2:
		out_name = args[2]
	if not LIGHTS.has(light_name):
		printerr("LIT_FAILED:unknown light " + light_name)
		quit(3)
		return

	var env := Environment.new()
	env.background_mode = Environment.BG_COLOR
	env.background_color = Color(0.08, 0.08, 0.08)
	env.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	env.ambient_light_color = Color(0, 0, 0)
	env.ambient_light_energy = 0.0
	env.tonemap_mode = Environment.TONE_MAPPER_LINEAR
	var we := WorldEnvironment.new()
	we.environment = env
	get_root().add_child(we)

	var scene: PackedScene = load("res://" + glb_name)
	if scene == null:
		printerr("LIT_FAILED:load " + glb_name)
		quit(3)
		return
	get_root().add_child(scene.instantiate())

	var cam := Camera3D.new()
	cam.projection = Camera3D.PROJECTION_ORTHOGONAL
	cam.size = 7.0
	cam.position = Vector3(0, 0, 6)
	get_root().add_child(cam)
	cam.look_at(Vector3.ZERO, Vector3.UP)
	cam.current = true

	var light := DirectionalLight3D.new()
	light.light_energy = 0.9
	light.light_color = Color(1, 1, 1)
	light.shadow_enabled = false
	get_root().add_child(light)
	(light as DirectionalLight3D).look_at_from_position(Vector3.ZERO, LIGHTS[light_name], Vector3.UP)

	for i in range(8):
		await process_frame
	await RenderingServer.frame_post_draw
	var img := get_root().get_texture().get_image()
	if img == null or img.get_width() == 0:
		printerr("LIT_FAILED:no viewport image (headless dummy driver?)")
		quit(3)
		return
	var out_path := "res://" + out_name
	DirAccess.make_dir_recursive_absolute(ProjectSettings.globalize_path("res://" + out_name.get_base_dir()))
	var err := img.save_png(out_path)
	if err != OK:
		printerr("LIT_FAILED:save_png err " + str(err))
		quit(3)
		return
	var sum := 0.0
	var count := 0
	for y in range(0, img.get_height(), 2):
		for x in range(0, img.get_width(), 2):
			var c := img.get_pixel(x, y)
			sum += (c.r + c.g + c.b) / 3.0 * 255.0
			count += 1
	var info := {
		"light": light_name,
		"file": out_name.get_file(),
		"width": img.get_width(),
		"height": img.get_height(),
		"meanLuminance": sum / maxf(1.0, float(count)),
		"renderer": _renderer_info(),
	}
	print("GODOT_LIT_JSON:" + JSON.stringify(info))
	quit(0)

func _renderer_info() -> Dictionary:
	return {
		"method": str(ProjectSettings.get_setting("rendering/renderer/rendering_method", "")),
		"driver": str(ProjectSettings.get_setting("rendering/renderer/rendering_driver", "")),
		"videoAdapter": OS.get_video_adapter_driver_info(),
		"display": DisplayServer.get_name(),
		"version": Engine.get_version_info().get("string", ""),
	}
