# Offline VST3 effects on Windows x64

Install 64-bit Python 3.13 with the Windows Python launcher. Run once in PowerShell.

```powershell
$hostDir = Join-Path $env:LOCALAPPDATA 'OpenChatCut\vst3'
py -3.13 -m venv $hostDir
& "$hostDir\Scripts\python.exe" -m pip install pedalboard==0.9.26
```

The Windows installer includes the helper script. Python, Pedalboard and third-party effects are separate installations. Only scan trusted plug-ins. Each plug-in runs in a separate process under your Windows account with its normal permissions. A scan may trigger vendor licensing windows.

Install x64 effects in either standard folder, then scan again after installation.

- `%CommonProgramFiles%\VST3`
- `%LOCALAPPDATA%\Programs\Common Files\VST3`

Scanning tries up to 256 bundles in sequence. Instruments, linked paths, unsupported multi-effect containers, plug-ins with more than 2048 parameters and failed inspections are skipped. Each inspection has 15 seconds. Only one scan or render runs at a time.

The renderer sends an ID from the last scan and normalized parameter values from 0 to 1. Each render loads a fresh instance. Input must be mono or stereo PCM16 WAV, 8 to 192 kHz, up to 128 MiB. Output keeps the sample rate, channel count and frame count, clips to PCM16 and omits trailing decay. Renders time out after two minutes.

For a local integration check from the repository root with Node 24 and TDR Nova installed, run the following command. This loads installed plug-ins and checks that changing output gain changes the rendered bytes.

```powershell
node desktop/vst3.integration.ts "$hostDir\Scripts\python.exe" "TDR Nova"
```
