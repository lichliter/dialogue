# Dialogue

**English subtitles for any video in your browser, written on your own Mac.**

![An astronaut explains in Spanish how to cook on the space station, with English subtitles on the picture](docs/demo.webp)

Open a video in one of 14 languages and press **Start subtitles**. Dialogue listens to the tab, works out which language it is, and puts English subtitles on the picture. There is no account and no cloud. The sound never leaves your computer.

Most video never gets subtitles in another language. Dialogue makes them while you watch, and tries to make them feel like real ones: on time, on the picture, and gone when the line is over.

## What it does

- **Hears 14 languages:** Arabic, Chinese, Dutch, English, French, German, Greek, Italian, Japanese, Korean, Polish, Portuguese, Spanish and Vietnamese. It names the language itself, and follows along when speakers switch.
- **Is on time where it can be.** A line can't be translated before it has been said, so live subtitles are always late. When a page streams an ordinary HLS playlist, Dialogue opens a second, silent copy of the video and plays it 25 seconds ahead of you. Each subtitle is then ready before its line starts. This needs a recent Chrome, which plays HLS by itself. It was tested with version 159.
- **Works everywhere else too.** On other pages it listens to the tab, and a subtitle follows one or two seconds after its line ends.
- **Shows both languages** if you want to learn from it.

## Install

You need a Mac with Apple silicon, Chrome 121 or newer (or another Chromium browser), [uv](https://docs.astral.sh/uv/) and about 4 GB of disk space.

```sh
git clone https://github.com/lichliter/dialogue.git
cd dialogue
./scripts/setup    # once: installs into this folder and downloads the models
./scripts/start    # each time: leave this window open while you watch
```

Then add the extension, once: open `chrome://extensions`, turn on **Developer mode**, press **Load unpacked** and choose the folder `extension/unpacked`.

Play a video, click the Dialogue icon and press **Start subtitles**. In Finder you can double-click **Start Dialogue.command** instead of using a terminal.

## How it works

| Step | Made with | What comes out |
|---|---|---|
| Find the phrases | Silero VAD | where someone speaks, and where they pause |
| Hear the words | Cohere Transcribe 2 | the text, its language, and a time for every word |
| Keep sentences whole | | an unfinished sentence waits for its end |
| Write the English | Hy-MT3 1.8B | one line, with the last two as context |
| Show it | Chrome extension | a subtitle on the picture, when the line is said |

The extension records the tab and sends the sound to a small Python service on the same Mac. Both models run on the Mac's GPU with [MLX](https://github.com/ml-explore/mlx).

## Decisions behind it

**A late subtitle is worse than a rough one.** You read it while the next person is already talking, and the scene stops making sense. So the small translator is the default although the big one is slightly better, a line that comes too late is dropped, and the popup says how many were.

**Sentences, not words.** Subtitles that grow word by word keep rewriting themselves under your eyes. Dialogue waits for a pause and shows a finished line once. If someone talks for six seconds without a pause, it cuts at the quietest moment, shows the sentences that are complete and keeps the beginning of the next one until the rest has been said.

**A quick answer doesn't push the question away.** If a reply comes before you could have read the line above it, both stay on screen for a moment.

<img src="docs/popup.png" width="280" align="right" alt="The popup: Reading ahead, Spanish, ready 2 seconds early. Below it the spoken language, what to show, and a Stop button.">

**It says what it is doing.** The popup shows the language it hears, and whether it reads ahead or how far it is behind. If the service isn't running, it tells you what to start.

**Privacy you can check.** The service runs in a macOS sandbox that blocks every connection beyond the Mac itself. It writes no sound and no text to disk, and only answers this extension.

## How good is it?

Tested on 112 recordings, eight per language, of people reading aloud ([FLEURS](https://huggingface.co/datasets/google/fleurs)). The program had to find the phrases, name the language and write the English, as it does in the browser.

| Language | Words misheard | Match with a person's English |
|---|---:|---:|
| Arabic | 11.6% | 61 |
| Chinese | 5.0% | 63 |
| Dutch | 6.1% | 59 |
| English | 3.2% | |
| French | 6.5% | 59 |
| German | 2.2% | 70 |
| Greek | 4.9% | 67 |
| Italian | 0.0% | 62 |
| Japanese | 3.0% | 54 |
| Korean | 2.0% | 65 |
| Polish | 0.7% | 63 |
| Portuguese | 3.4% | 70 |
| Spanish | 1.6% | 60 |
| Vietnamese | 1.8% | 60 |
| **Average** | **3.7%** | **62** |

It named the right language for all 250 lines, and took 0.59 seconds per line on an M1 Pro (median). Chinese, Japanese and Korean count characters instead of words. The match is chrF, which compares spelling on a scale to 100. Two people who both translate well rarely get much above 70. Eight recordings give a rough idea of a language, not a ranking.

What to expect in practice:

- Clear speech works best, as in interviews, news and lectures.
- Whispering, shouting, music and people talking over each other are much harder than this test. So are slang, jokes and names.
- When it mishears a word, the English can be fluent and wrong.
- It only knows its 14 languages, and takes any other for one of them.
- It hasn't been tried on protected streaming services.

`DIALOGUE_TRANSLATOR=7b ./scripts/setup` and `DIALOGUE_TRANSLATOR=7b ./scripts/start` use a bigger translator. It is a little better, three times slower and takes 3 GB more memory.

## Development

```sh
uv run pytest                                  # the service, without the models
uv run python -m tests.replay FILE.wav         # play a recording to the running service
uv run python -m tests.fleurs                  # repeat the measurements above
cd extension && npm ci && npm test             # build the extension and test its logic
npx playwright install chromium && npm run test:browser   # drive it in a real browser
```

The extension is written in TypeScript in `extension/src`. The built JavaScript in `extension/unpacked` is part of the repository, so that nobody needs Node to use it.

## Credits

[Cohere Transcribe 2](https://huggingface.co/CohereLabs/cohere-transcribe-2.0) and [Hy-MT3](https://huggingface.co/tencent/Hy-MT3-1.8B) (both Apache 2.0), [Silero VAD](https://github.com/snakers4/silero-vad) (MIT). The recognizer's MLX code is adapted from [mlx-audio](https://github.com/Neywa-Labs/mlx-audio) (MIT). The video in the demo is NASA's *Cocina espacial*, in the public domain. NASA doesn't endorse this project.

MIT license.
