# VST3 effects

The Windows x64 desktop application can apply installed VST3 effects to a clip. The application renders the effect to a new audio file. It does not run the effect during playback.

VST2 effects and VST3 instruments are not supported.

> [!WARNING]
> Install and scan only effects that you trust. Each effect runs with the permissions of your Windows account.

## Set up the host

1. Install 64-bit Python 3.13. Include the Windows Python launcher.
2. Put the x64 effects in one of these folders:

   - `%CommonProgramFiles%\VST3`
   - `%LOCALAPPDATA%\Programs\Common Files\VST3`

3. Start OpenChatCut.
4. Select an audio clip or a video clip.
5. Open the Inspector.
6. Click **Scan installed effects**.

The first scan makes a Python environment and installs Pedalboard 0.9.26. The computer must have an internet connection for this step.

If the first scan cannot make the environment, run these commands in PowerShell:

```powershell
$hostDir = Join-Path $env:LOCALAPPDATA 'OpenChatCut\vst3'
py -3.13 -m venv $hostDir
& "$hostDir\Scripts\python.exe" -m pip install pedalboard==0.9.26
```

## Apply an effect

1. Select an effect from the list.
2. Set the parameters.
3. Click **Apply effect**.

The render starts from the original audio. It replaces the effect that is on the clip. It also removes voice isolation, voice cleanup, and audio normalization from the clip.

To remove the effect, click **Remove rendered effect**.

## Limits

| Item | Limit |
|---|---|
| Effects in one scan | 256 |
| Parameters for each effect | 2048 |
| Time to examine one effect | 15 seconds |
| Time to render one clip | 2 minutes |
| Input audio | Mono or stereo PCM16 WAV |
| Input sample rate | 8 kHz to 192 kHz |
| Input size | 128 MiB |

- The scan ignores linked paths and effects that it cannot open.
- An effect can show a license window during a scan.
- Only one scan or render can run at a time.
- The output has the same length as the input. The render removes sound that continues after the end of the clip.

## Test the host

This test uses the installed effect TDR Nova.

1. Open PowerShell in the root folder of the repository.
2. Set the path of the Python environment.

   ```powershell
   $hostDir = Join-Path $env:LOCALAPPDATA 'OpenChatCut\vst3'
   ```

3. Run the test.

   ```powershell
   node desktop/vst3.integration.ts "$hostDir\Scripts\python.exe" "TDR Nova"
   ```
