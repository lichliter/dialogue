"""How well does it hear and translate? Eight FLEURS clips per language, cut into phrases as in Chrome.
python -m tests.fleurs   Needs the network the first time. FLEURS is CC BY 4.0, by Google."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import csv
import io
from pathlib import Path
import re
import tarfile
import time
import unicodedata
from urllib.request import urlopen
import wave

import numpy as np

from dialogue import service
from dialogue.models import LANGUAGES
from dialogue.segments import RATE, Phrases

CLIPS = Path(__file__).resolve().parents[1] / "models/fleurs"
URL = "https://huggingface.co/datasets/google/fleurs/resolve/main/data/"
CODES = {"ar": "ar_eg", "zh": "cmn_hans_cn", "nl": "nl_nl", "en": "en_us", "fr": "fr_fr", "de": "de_de", "el": "el_gr",
         "it": "it_it", "ja": "ja_jp", "ko": "ko_kr", "pl": "pl_pl", "pt": "pt_br", "es": "es_419", "vi": "vi_vn"}
BY_CHARACTER = "zh", "ja", "ko"


def table(code):
    path = CLIPS / f"{code}.tsv"
    if not path.exists():
        path.write_bytes(urlopen(f"{URL}{code}/test.tsv").read())
    rows = csv.reader(io.StringIO(path.read_text()), delimiter="\t", quoting=csv.QUOTE_NONE)
    return {row[1]: row for row in rows}


def clips(language, english, count=8):
    """Read only the start of each archive. They are large."""
    code, found = CODES[language], {}
    rows = table(code)
    folder = CLIPS / code
    if not folder.exists():
        folder.mkdir()
        with urlopen(f"{URL}{code}/audio/test.tar.gz") as f, tarfile.open(fileobj=f, mode="r|gz") as archive:
            for member in archive:
                name = Path(member.name).name
                if name in rows and rows[name][0] in english and rows[name][0] not in found.values():
                    found[name] = rows[name][0]
                    (folder / name).write_bytes(archive.extractfile(member).read())
                if len(found) == count:
                    break
    for path in sorted(folder.iterdir()):
        row = rows[path.name]
        yield path, row[2], english[row[0]]


def samples(path):
    import soundfile
    return soundfile.read(path, dtype="float32")[0]


def plain(text):
    text = unicodedata.normalize("NFKC", text).casefold()
    return re.sub(r"\s+", " ", "".join(" " if unicodedata.category(c)[0] in "PSZ" else c for c in text)).strip()


def errors(said, heard, by_character):
    a, b = ((list(plain(t).replace(" ", "")) if by_character else plain(t).split()) for t in (said, heard))
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        last, row[0] = row[0], i
        for j, y in enumerate(b, 1):
            last, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, last + (x != y))
    return row[-1], len(a)


def chrf(written, wanted):
    """Similarity to a person's translation, from 0 to 100. Good subtitles rarely pass 70."""
    precision, recall = [], []
    for n in range(1, 7):
        a, b = (Counter(t[i:i + n] for i in range(len(t) - n + 1)) for t in (plain(written), plain(wanted)))
        if a and b:
            same = (a & b).total()
            precision.append(same / a.total())
            recall.append(same / b.total())
    p, r = np.mean(precision or [0]), np.mean(recall or [0])
    return 500 * p * r / (4 * p + r) if p + r else 0


def main():
    CLIPS.mkdir(parents=True, exist_ok=True)
    english = {row[0]: row[2] for row in table("en_us").values()}
    with ThreadPoolExecutor(7) as pool:
        found = dict(zip(CODES, pool.map(lambda k: list(clips(k, english)), CODES)))
    service.load_models()
    phrases, seconds, played, total = Phrases(), [], 0, []
    print("Language      Errors  Named right  Similarity to a human translation")
    for language, name in LANGUAGES.items():
        wrong = said = right = lines = 0
        similar = []
        for path, text, reference in found[language]:
            sound = np.concatenate((samples(path), np.zeros(RATE, np.float32)))
            played += len(sound) / RATE
            phrases.reset()
            heard, written, prior, left, earlier = [], [], {}, 0., []
            for phrase in phrases.feed(sound):
                begun = time.perf_counter()
                named, shown, left, evidence = service.caption(phrase, None, prior, left, earlier, 0)
                seconds.append(time.perf_counter() - begun)
                for line, english_line in shown:
                    heard.append(line.text)
                    written.append(english_line)
                    earlier = [*earlier, (line.text, english_line)][-2:]
                    lines += 1
                    right += named == language
                if shown:
                    prior = {k: (prior.get(k, 0) + max(-6., v)) / 2 for k, v in evidence.items()}
            e, n = errors(text, ("" if language in ("zh", "ja") else " ").join(heard), language in BY_CHARACTER)
            wrong, said = wrong + e, said + n
            similar.append(chrf(" ".join(written), reference))
        total.append((wrong / said, right / lines, np.mean(similar)))
        print(f"{name:12} {100 * wrong / said:6.1f}%  {right:4} of {lines:3}  " + ("" if language == "en" else f"{np.mean(similar):8.0f}"), flush=True)
    print(f"Average      {100 * np.mean([t[0] for t in total]):6.1f}%  {100 * np.mean([t[1] for t in total]):9.0f}%  "
          f"{np.mean([t[2] for k, t in zip(LANGUAGES, total) if k != 'en']):8.0f}")
    print(f"{np.median(seconds):.2f} s per line (median), {played / sum(seconds):.0f} times faster than the sound")


if __name__ == "__main__":
    main()
