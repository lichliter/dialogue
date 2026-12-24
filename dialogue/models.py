"""The two models, pinned to exact versions."""
import os
from pathlib import Path
import sys

from huggingface_hub import snapshot_download

# Cohere's codes for the languages it can hear.
LANGUAGES = {
    "ar": "Arabic", "zh": "Chinese", "nl": "Dutch", "en": "English", "fr": "French", "de": "German",
    "el": "Greek", "it": "Italian", "ja": "Japanese", "ko": "Korean", "pl": "Polish", "pt": "Portuguese",
    "es": "Spanish", "vi": "Vietnamese",
}
HEARING = "mlx-community/cohere-transcribe-2.0-8bit", "062c60e1cbad7fdb2591235b569fb8ba6b709f8b"
ENGLISH = {
    "1.8b": ("netprojects/Hy-MT3-1.8B-MLX-4bit", "a572655f84438b228263a278e4da57e79c3a3806"),
    "7b": ("netprojects/Hy-MT3-7B-MLX-4bit", "d0c36a26586a4d2eccd8bf68aff5be1f079a9865"),
}
FILES = ["*.json", "*.jinja", "*.safetensors"]


def translator():
    """The small translator keeps up on any recent Mac. The big one is a little better and three times slower."""
    size = os.environ.get("DIALOGUE_TRANSLATOR", "1.8b").lower()
    if size not in ENGLISH:
        raise ValueError("DIALOGUE_TRANSLATOR is 1.8b or 7b")
    return ENGLISH[size]


def folder(model, *, download=False):
    repo, revision = model
    return Path(snapshot_download(repo, revision=revision, allow_patterns=FILES, local_files_only=not download))


if __name__ == "__main__":
    download = "--check" not in sys.argv
    for model in (HEARING, translator()):
        try:
            folder(model, download=download)
        except FileNotFoundError:
            sys.exit(f"{model[0]} is missing. Run ./scripts/setup")
