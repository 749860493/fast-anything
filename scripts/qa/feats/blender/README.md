# Blender Classroom GPU check

This Windows QA case measures a complete Blender launch, scene load, render and PNG write. It uses [Classroom by Christophe Seux (CC0)](https://www.blender.org/download/demo-files/) from [Blender's archive](https://download.blender.org/demo/test/classroom.zip). Assets stay in `target/feats/blender-lab`. The archive SHA-256 is `0f0ecc58d45f12b2f4272a53e2d8e69135518e16e956b118f10c20d8dcfdf5e6`.

Use a disposable PowerShell 7.4+ session at the repository root with a built V4, Blender 5.3, a single OptiX GPU and host Python with Pillow. The setup checks each extracted file against the pinned archive and redirects V4 state and Blender settings into the lab. Only the first command needs network access if the archive is missing. Omit `-Fetch` for offline setup with an existing `assets/classroom.zip`.

```powershell
. ./scripts/qa/feats/blender/setup.ps1 -Fetch
node dist/cli.js resources --runs 3 --workload classroom --json --cwd $project
```

V4 launches Blender directly with factory defaults, automatic scripts disabled and Blender offline. The script requires the OptiX device override and selects only the GPU. Both workloads render `renderCam` at frame 1, 320 × 180, eight fixed Cycles samples and seed 42, without denoising or adaptive sampling. The single deliverable is the combined RGBA8 PNG. The experimental `classroom-combined` workload disables 14 auxiliary passes on the interior layer. Use it only for this preview with no compositor or pass consumers.

## Compare the two outputs

Use a fresh output directory for each render. The following pair runs separately from the V4 resource measurements.

```powershell
$pair = Join-Path $lab ([guid]::NewGuid().ToString('N'))
foreach ($name in 'reference','candidate') {
    $out = [IO.Directory]::CreateDirectory((Join-Path $pair $name))
    $argv = @('--background','--factory-startup','--disable-autoexec','--offline-mode',
        '--quiet','--log-level','error','--python-exit-code','17','--python',"$project/render.py",'--')
    if ($name -eq 'candidate') { $argv += '--combined-only' }
    $argv += @('--cycles-device','OPTIX')
    Push-Location $out.FullName
    try {
        & $Blender @argv
        if ($LASTEXITCODE) { throw "Render failed for $name" }
    } finally { Pop-Location }
}
python -B scripts/qa/feats/blender/compare.py "$pair/reference/frame-0001.png" "$pair/candidate/frame-0001.png"
if ($LASTEXITCODE) { throw 'Output changed' }
```

The renderer removes only volatile PNG `tEXt` entries keyed `Date`, `RenderTime` and `cycles.interior.{total_time,render_time,synchronization_time}`. All other chunks, including compressed image data and color information, are preserved. The independent check requires exact decoded pixels, metadata and normalized file bytes. V4 also checks output consistency within each workload. Running two separate `resources` reports alone cannot establish equivalence or savings.

## Scope of the evidence

On Blender 5.3.1 and a GeForce RTX 3050 the saved frame-1 pair matched. Its decoded RGBA8 SHA-256 was `124ed4dbbff342c4a23f03dced2a1412731e5f8fc71c67537ca0ea7bf4cd08d9` and normalized PNG SHA-256 was `e01acbebe6b0e8c23494cde6af032f9e65ae272c349ef9f2e759d9333172eb6f`. Check each local pair independently.

A two-frame experiment (`--animation` with and without `--persistent` before the device arguments) failed exact equality on frame 2. At pixel (9, 130) the blue channel changed from 24 to 25. Repeated baseline renders also varied. The workloads therefore cover only frame 1.

Blender started child processes on this machine. When available, `resources.directGpu` describes only Blender's PID. Child GPU usage is excluded. These diagnostics cannot establish whole-job GPU or VRAM savings or trigger a regression decision. In three still runs V4 observed 21 processes per job. The median whole-job duration was 7.014 s. The median main-process GPU engine time was 498.657 ms and the sampled dedicated-memory peak was 965,455,872 bytes. These readings belong to the still test only.
