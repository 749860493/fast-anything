"""Render the first camera view of Christophe Seux's Classroom (CC0)."""
import hashlib
import os
from pathlib import Path
import sys
import zlib

import bpy

SCENE_SHA256 = "5c526ea3f280566e80253673c9955640527cd0f247ea41b1742620b5bc39f7a4"
TIMES = {
    b"Date", b"RenderTime", b"cycles.interior.total_time",
    b"cycles.interior.render_time", b"cycles.interior.synchronization_time",
}


def stable_png(png):
    """Keep the original PNG chunks except for measured times and the date."""
    if not png.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("Invalid PNG")
    data = bytearray(png[:8])
    start = 8
    while start < len(png):
        size = int.from_bytes(png[start:start + 4], "big")
        end = start + size + 12
        kind = png[start + 4:start + 8]
        if end > len(png) or zlib.crc32(png[start + 4:end - 4]) != int.from_bytes(png[end - 4:end], "big"):
            raise ValueError("Invalid PNG chunk")
        if kind != b"tEXt" or png[start + 8:end - 4].partition(b"\0")[0] not in TIMES:
            data.extend(png[start:end])
        if kind == b"IEND" and end == len(png):
            return bytes(data)
        start = end
    raise ValueError("No PNG end marker")


def main():
    if bpy.app.online_access or bpy.context.preferences.filepaths.use_scripts_auto_execute:
        raise RuntimeError("Run offline with --disable-autoexec")
    if sys.argv[-2:] != ["--cycles-device", "OPTIX"]:
        raise RuntimeError("This test requires an explicit OptiX-only device override")
    source = Path(os.environ["FA_BLENDER_SCENE"])
    if not source.is_absolute() or hashlib.sha256(source.read_bytes()).hexdigest() != SCENE_SHA256:
        raise RuntimeError("Use the pinned Classroom archive")
    if bpy.ops.wm.open_mainfile(filepath=str(source), load_ui=False, use_scripts=False) != {"FINISHED"}:
        raise RuntimeError("Could not open Classroom")

    scene = bpy.context.scene
    render = scene.render
    if (scene.name, scene.camera.name, render.engine) != ("_mainScene", "renderCam", "CYCLES"):
        raise RuntimeError("Expected the original main Cycles camera")
    if scene.sequence_editor or render.use_compositing:
        raise RuntimeError("Expected the original direct camera render")
    if any(lib.is_missing for lib in bpy.data.libraries):
        raise RuntimeError("A linked library is missing")
    for image in bpy.data.images:
        if image.source == "FILE" and not image.packed_file:
            if not Path(bpy.path.abspath(image.filepath, library=image.library)).is_file():
                raise RuntimeError(f"Missing texture: {image.name}")

    prefs = bpy.context.preferences.addons["cycles"].preferences
    prefs.compute_device_type = "OPTIX"
    devices = prefs.get_devices_for_type("OPTIX")
    gpu = [dev for dev in devices if dev.type == "OPTIX"]
    if len(gpu) != 1:
        raise RuntimeError("Use one supported OptiX GPU")
    for dev in devices:
        dev.use = dev.type == "OPTIX"
    if not prefs.has_active_device():
        raise RuntimeError("No active OptiX GPU")
    print("OptiX only:", gpu[0].name, flush=True)

    scene.cycles.device = "GPU"
    scene.cycles.seed = 42
    scene.cycles.use_animated_seed = False
    scene.cycles.samples = 8
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.use_denoising = False
    scene.cycles.time_limit = 0
    render.resolution_x = 320
    render.resolution_y = 180
    render.resolution_percentage = 100
    render.use_persistent_data = "--persistent" in sys.argv
    render.use_stamp = False
    render.use_stamp_filename = False
    render.use_stamp_date = False
    render.use_stamp_render_time = False
    render.image_settings.file_format = "PNG"
    render.image_settings.color_mode = "RGBA"
    render.image_settings.color_depth = "8"
    render.image_settings.compression = 15
    if "--combined-only" in sys.argv:
        # This specific preview exports only Combined, with no compositor or denoiser.
        layer = scene.view_layers["interior"]
        for name in (
            "ambient_occlusion", "diffuse_color", "diffuse_direct", "diffuse_indirect",
            "emit", "glossy_color", "glossy_direct", "glossy_indirect", "normal",
            "object_index", "transmission_color", "transmission_direct", "transmission_indirect", "z",
        ):
            setattr(layer, "use_pass_" + name, False)
    frames = (1, 2) if "--animation" in sys.argv else (1,)
    for frame in frames:
        scene.frame_set(frame)
        path = Path.cwd() / f"frame-{frame:04}.png"
        render.filepath = str(path)
        if bpy.ops.render.render(write_still=True) != {"FINISHED"} or not path.is_file():
            raise RuntimeError(f"Frame {frame} did not finish")
        png = stable_png(path.read_bytes())
        path.write_bytes(png)
        print(path.name, hashlib.sha256(png).hexdigest(), flush=True)


main()
