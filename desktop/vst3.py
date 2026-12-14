import hashlib
import io
import json
import os
from pathlib import Path
import sys
import wave

# Native plug-ins sometimes log to stdout. Keep the binary reply separate.
reply = os.fdopen(os.dup(1), "wb")
os.dup2(2, 1)

import numpy as np
from pedalboard import load_plugin

LIMIT = 128 * 1024 * 1024


def _same_path(left: Path, right: Path) -> bool:
    return os.path.normcase(str(left)) == os.path.normcase(str(right))


def installed():
    for base in ("CommonProgramFiles", "LOCALAPPDATA"):
        raw = os.environ.get(base)
        if not raw:
            continue
        root = Path(raw)
        if base == "LOCALAPPDATA":
            root /= "Programs/Common Files"
        root /= "VST3"
        if not root.is_dir() or not _same_path(root.resolve(), root):
            continue
        for directory, folders, files in os.walk(root):
            for name in folders[:] + files:
                path = Path(directory, name)
                bundle = name.lower().endswith(".vst3")
                if name in folders and (bundle or path.is_junction() or path.is_symlink()):
                    folders.remove(name)
                if bundle and _same_path(path.resolve(), path):
                    yield hashlib.sha256(str(path).encode()).hexdigest(), path


def render(plugin, values):
    params = plugin.parameters
    for key, value in values.items():
        if key not in params or not 0 <= value <= 1:
            raise ValueError("Invalid VST3 parameter")
        params[key].raw_value = value

    with wave.open(io.BytesIO(sys.stdin.buffer.read(LIMIT + 1))) as source:
        channels, width, rate, frames = source.getparams()[:4]
        if (channels not in (1, 2) or width != 2 or not 8000 <= rate <= 192000
                or not 0 < frames * channels * width <= LIMIT - 44):
            raise ValueError("Expected mono or stereo PCM16 WAV")
        pcm = np.frombuffer(source.readframes(frames), dtype="<i2").reshape(frames, channels)
    audio = pcm.T.astype(np.float32) / 32768
    result = plugin.process(audio, rate)
    if result.shape != audio.shape or not np.isfinite(result).all():
        raise ValueError("Invalid VST3 output")
    with wave.open(reply, "wb") as output:
        output.setparams((channels, 2, rate, frames, "NONE", ""))
        output.writeframes(np.clip(np.rint(result.T * 32768), -32768, 32767).astype("<i2").tobytes())


def main():
    request = json.loads(sys.stdin.buffer.readline(1024 * 1024))
    plugins = dict(installed())
    if request["action"] == "list":
        return list(plugins)[:256]
    plugin = load_plugin(str(plugins[request["id"]]))
    if not plugin.is_effect:
        return None
    if request["action"] == "render":
        render(plugin, request["parameters"])
        return None
    params = plugin.parameters
    if len(params) > 2048:
        raise ValueError("Too many VST3 parameters")
    return {"id": request["id"], "name": plugin.name, "parameters": [
        {"key": key, "label": param.name, "value": param.raw_value}
        for key, param in params.items()
    ]}


if __name__ == "__main__":
    result = main()
    if result is not None:
        reply.write(json.dumps(result, allow_nan=False).encode())
    reply.flush()
