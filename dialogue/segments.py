"""Cut a stream of 16 kHz sound into spoken phrases."""
from pathlib import Path
from typing import NamedTuple

import numpy as np

RATE = 16000
FRAME = 512  # 32 ms, the step of the voice detector.
VOICE_MODEL = Path(__file__).resolve().parents[1] / "models/silero.onnx"


class VoiceDetector:
    """Silero VAD. Says how likely each 32 ms of sound contains a voice."""

    def __init__(self):
        import onnxruntime as ort

        options = ort.SessionOptions()
        options.intra_op_num_threads = options.inter_op_num_threads = 1
        self.session = ort.InferenceSession(str(VOICE_MODEL), options, providers=["CPUExecutionProvider"])
        self.reset()

    def reset(self):
        self.state = np.zeros((2, 1, 128), np.float32)
        self.context = np.zeros(64, np.float32)

    def __call__(self, frame):
        window = np.concatenate((self.context, frame))[None]
        chance, self.state = self.session.run(None, {
            "input": window, "state": self.state, "sr": np.array(RATE, np.int64)})
        self.context = frame[-64:].copy()
        return chance.item()


class Phrase(NamedTuple):
    start: int          # Samples since the stream began.
    end: int            # Where the last word stops.
    audio: np.ndarray   # Goes on for a moment after that.
    before: np.ndarray  # The sound that led up to it, for context.
    cut: bool = False   # The speaker went on, and the next phrase starts right here.


class Phrases:
    """A phrase ends at a pause, or after six seconds at its quietest recent moment."""

    lead = 10       # Frames to keep from before the first voiced one.
    pause = 14      # Frames without a voice that end a phrase, 0.45 s.
    after = 7       # Frames to keep once the voice has stopped.
    longest = 188
    shortest = 4    # Voiced frames. A click or a cough has fewer.
    context = 8 * RATE  # A short phrase comes with this much sound in all.

    def __init__(self, detector=None):
        self.detector = detector or VoiceDetector()
        self.reset()

    def reset(self):
        self.detector.reset()
        self.sound = np.empty(0, np.float32)
        self.heard = 0       # Samples received. The kept sound ends here.
        self.checked = 0     # Samples the detector has seen.
        self.first = None    # Start of the open phrase.
        self.follows = False  # It begins at a cut.

    def _between(self, start, end):
        base = self.heard - len(self.sound)
        return self.sound[max(0, start - base):max(0, end - base)].copy()

    def _phrase(self, end, cut=False):
        stop = end if cut else min(end, self.voice + self.after * FRAME)
        # A long phrase explains itself, and too much from before could be another speaker's language.
        before = max(RATE, self.context - (stop - self.first))
        if self.follows:
            before = self.context  # The last phrase may have left the start of a sentence for this one.
        return Phrase(self.first, min(end, self.voice), self._between(self.first, stop),
                      self._between(self.first - before, self.first), cut)

    def _quietest(self):
        """The calmest of the last 1.5 seconds, as a place to cut without splitting a word."""
        recent = np.array(self.levels[-47:])
        smooth = np.convolve(recent, np.ones(5) / 5, mode="valid")
        return self.first + (len(self.levels) - len(recent) + int(smooth.argmin()) + 3) * FRAME

    def feed(self, samples):
        self.heard += len(samples)
        keep = self.context + (self.longest + self.lead) * FRAME + len(samples)
        self.sound = np.concatenate((self.sound, samples))[-keep:]
        while self.checked + FRAME <= self.heard:
            frame = self._between(self.checked, self.checked + FRAME)
            chance = self.detector(frame)
            self.checked += FRAME
            if self.first is None:
                if chance < .5:
                    continue
                self.first = max(0, self.checked - (self.lead + 1) * FRAME)
                self.levels = [0.] * ((self.checked - self.first) // FRAME - 1)
                self.count = 0
                self.follows = False
            self.levels.append(float(np.mean(frame ** 2)))
            if chance >= .35:
                self.voice = self.checked
                self.count += chance >= .5
            if self.checked - self.voice >= self.pause * FRAME:
                if self.count >= self.shortest:
                    yield self._phrase(self.checked)
                self.first = None
            elif len(self.levels) >= self.longest:
                cut = self._quietest()
                yield self._phrase(cut, cut=True)
                self.levels = self.levels[(cut - self.first) // FRAME:]
                self.first = cut
                # The rest belongs to the same sentence, however short.
                self.count = self.shortest
                self.follows = True
