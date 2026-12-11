# The, Um... Audio Editor

A web page for cleaning up a podcast episode: it finds the ums, likes and long
pauses, lets you listen to each one, and cuts the ones you don't want. It can
also even out the volume. It runs entirely in the browser (Chrome, Edge,
Safari, Firefox; Mac or PC). Nothing is installed and nothing is uploaded.

It's plain HTML, CSS and JavaScript with no build step, so it can be hosted
as-is on GitHub Pages.

## Using it

1. Open the page and choose the episode's audio (MP3, WAV, M4A, …). You can
   also add its transcript as a `.vtt` or `.srt` file. Dropping both files
   at once works too.
2. **Review** tab: everything it found, by kind. Open a kind to see the list.
   - ▶ plays a few seconds either side of a spot (how many is set in Settings).
   - **Cut** / **Remove** cuts it. **Shorten** (pauses only) leaves a set
     length of the pause. **Restore** puts it back. **Keep** marks it as fine,
     so stepping through and "Cut all" skip it.
   - **Step through** with Next / Prev (or <kbd>N</kbd> / <kbd>P</kbd>) to go
     one spot at a time. Each spot plays as you reach it, and <kbd>C</kbd>
     cuts it.
3. **Waveform:** drag across it to select, then press <kbd>X</kbd> to cut. Drag
   a cut's pink handles to move its edges. Ctrl+scroll zooms. The dashed teal
   line is the silence level.
4. **Transcript:** click a word to jump to it, and shift-click a second word
   to select everything in between. Cut words are struck through. The coloured
   pills are pauses (blue), sounds with no word (orange, "um?"), and breaths.
5. **Hear cuts** (or <kbd>H</kbd>) switches playback between the edit and the
   original.
6. **Export:**
   - **Edited audio:** a WAV with the cuts made, plus volume levelling if
     it's on.
   - **Audacity labels:** to make the cuts in Audacity yourself.
   - **Edited transcript:** a VTT re-timed to the edit.
   - **Project backup:** a file to carry your work to another computer.

Work is kept only while the tab is open: reloading, or opening the same audio
file again in that tab, picks up where you left off. Closing the tab forgets
it, so nothing stays on the device. Export a project backup to keep it, and
use **Open project…** at the top to bring it back after loading the same audio.

## What it finds

| Kind | How |
|---|---|
| **Fillers**, **Verbal tics**, your own lists | Searches the transcript for each word or phrase in the Word lists tab. Matching ignores capitals and punctuation. `umm*` matches any ending. |
| **Possible fillers (no word)** | Sound between two words that the transcript has no word for, loud enough to be speech. Captions often leave out "um" and "uh"; this finds them from the audio. |
| **Breaths & quiet sounds** | The same check, but quieter than speech. Hidden by default. |
| **Long pauses** | Quieter than the silence level for at least the set time (1 s by default). |

**The silence level.** No recording is truly silent. The page measures the
background noise and the talking level, and suggests a level a third of the
way between them. Settings shows a histogram of the episode's loudness, so
you can see what you're choosing.

**Volume levelling.** The audio is split into chunks (10 s by default). Each
chunk's talking loudness is measured, ignoring pauses and background noise.
Each chunk is then turned up or down toward the episode's average, with
limits on how far. Changes ramp smoothly, and peaks are never pushed past
−0.5 dB. This is the same idea as Audio Recorder JS's "Even out volumes".

### Transcripts

- **Word-timed VTT** is best. That's YouTube-style rolling captions with a
  time on every word, as written by Audio to Captions or yt-dlp.
- **Phrase-timed VTT or SRT** also works. YouTube Studio's download button
  gives this. Only each caption line is timed, so the page places the words
  itself: it matches each line's words to the bursts of sound in it, by how
  long each word should take to say. A burst can be left with no word, which
  is how a dropped "um" is found. A burst's sound is also scored for how much
  it sounds like a held "ummm" rather than words: fillers are darker, cross
  zero less, and change tone more slowly.

  On a 12-minute test clip this put word starts within about 0.09 s
  (median). About 1 in 10 were 0.45 s or more out, so check those cuts by
  ear. It found 38 possible fillers. About half matched what the word-timed
  version found, and many of the rest were real "um"s or drawn-out "tooo",
  "theee".
- **No transcript:** pauses, breaths and levelling still work. The word
  lists need a transcript.

## Limits

- The audio is never held in memory whole. Opening reads the file through
  once to measure it (a few seconds for a 15-minute episode). After that,
  playing and exporting decode just the part they need, straight from the
  file. So a 2-hour recording is no harder on memory than a 2-minute one.
- That works for M4A/MP4 (AAC or MP3 inside), MP3, WAV and AIFF. Other
  formats (Ogg, FLAC, WebM…) are decoded whole, which is fine when they're
  short; save a long one as M4A or MP3 first.
- Export is 16-bit WAV, about 10 MB a minute for stereo. Browsers have no
  built-in MP3 encoder. In Chrome and Edge it's written straight to the file
  you choose; elsewhere it's gathered into a download.

## Running it locally

Browsers won't load the page's modules from a `file://` address, so serve it:

```
npm start        # http://localhost:8765
npm test         # checks for the parsing, analysis, cuts, levelling and export code
```

No `npm install` is needed: there are no dependencies.

## Putting it on GitHub Pages

1. Make a repository and push this folder to it.
2. On GitHub, go to **Settings › Pages**. Under **Build and deployment**,
   choose **Deploy from a branch**, then branch `main` and folder `/ (root)`.
3. The page appears at `https://<username>.github.io/<repository>/` within a
   minute or two.

## Files

| | |
|---|---|
| `index.html`, `css/style.css` | The page |
| `js/main.js` | Start screen, top bar, keyboard, export |
| `js/app.js` | Shared state, the analysis pipeline, every edit action |
| `js/analysis.js` | Loudness envelope, silences, word ends, phrase alignment, untranscribed sounds, term search (pure) |
| `js/vtt.js` | Captions parsing (pure) |
| `js/edits.js` | The cut list, undo, time mapping (pure) |
| `js/level.js` | Volume levelling (pure) |
| `js/export.js` | WAV with crossfades, Audacity labels, re-timed VTT (pure) |
| `js/source.js` | Reading audio from the file a piece at a time: MP4/M4A, MP3, WAV, AIFF |
| `js/player.js` | Web Audio playback of the edit, decoded as it plays |
| `js/waveform.js` | The overview and the editable waveform |
| `js/transcript.js`, `js/sidebar.js` | The transcript and the right-hand panel |
| `js/settings.js` | Defaults, and saving to the browser |
| `tools/serve.js`, `tools/test.js` | Local server, tests |
