# CS 2200 Lab Feedback Meter

An anonymous audience-response tool for live labs and lectures.

Students open one URL on their phone — no app, no login. You ask a question, they
answer, and you see the shape of the room in real time without knowing who said
what.

- **Student side:** whatever the current question asks — one of two choices, one of
  several, several of several, a number, or a short answer. Dark, low-glare UI so
  a phone screen doesn't stand out in a dim lab, plus a **Slides** button to look
  back over what has been shown.
- **Presenter side:** five question types, with results shaped to the type. See
  [Questions](#questions).
- **Sessions:** several TAs can each run their own session, with its own student
  link, QR code, deck and answers. See [Sessions](#sessions).
- **Decks:** a shared library of uploaded PDFs; each session chooses one.
- Aggregates only. No names, ever.

---

## How it works

```
student phone ──answer──► server ──WebSocket──► that session's dashboard
   /s/ABC123                  │
                         answers counted per question,
                         kept per session
```

The app also presents your slides, so the "current slide" is a single source of
truth: when you advance, that session follows. Students may look back over the
slides already shown, but the server refuses anything ahead of where the class
has reached.

---

## Sessions

Different TAs can run different sessions at the same time without seeing each
other's responses.

- `/present` lists the sessions and lets you **create** one — give it a name like
  "Mon 2pm lab" — or **delete** an old one.
- Opening a session takes you to its dashboard. Its student link is **`/s/CODE`**,
  and that is what the QR code and the full-screen join page point at.
- Students never type a code: they scan the QR, and the code travels in the URL.
  A link with no code shows them "This link has no session".
- Each session keeps its **own** deck choice, slide position, question and answers.
- The **deck library is shared**, but the choice is per session — so two TAs can
  run different decks at the same time.
- Sessions nobody has touched for **7 days** are removed automatically. Deleting
  one from the chooser drops its answers immediately.

The session's name shows in the dashboard's app bar; click it to return to the
chooser.

---

## Quick start

```powershell
cd "C:\Users\adwai\OneDrive\Documents\Programming\CS 2200 TA\lab-feedback-meter"
npm install
```

### 1. Add your slides

Export the deck from Google Slides:

> **File → Download → PDF Document (.pdf)**

Then:

```powershell
npm run import-slides -- "C:\path\to\deck.pdf"
```

That writes `001.png`, `002.png`, … into `./slides`. (Or just drop your own
image files in `./slides` yourself — they sort naturally.)

> The repo ships **no slides**, and the deck library starts empty. Add a deck
> with **Decks → Upload PDF** in the dashboard, or with the command below.

### 2. Run it

```powershell
npm start
```

- Presenter: <http://localhost:3000/present>
- Student: <http://localhost:3000/>

For a real class you need a **public URL** so phones can reach it — see
[Hosting](#hosting) below.

### 3. Create a session and load your deck

Open the dashboard (`/present`) and **create a session** — that is what gives you
a student link and QR code. Then click **Upload deck** in the app bar and pick
your PDF (from Google Slides: *File → Download → PDF Document*). The dashboard
reports progress, then how many slides it loaded.

> **Decks are committed to git** so they outlive a restart — see
> [Making uploaded decks survive](#making-uploaded-decks-survive). Without a
> `GITHUB_TOKEN` on the host, an uploaded deck lives only on that server's disk
> and is lost when it restarts; the Decks dialog tells you which mode you are in.
> A session with no deck says **"Choose a slide deck"**.

### 4. Rehearse (optional)

Simulate a class of 14 students, with a mix of answers, to check the dashboard:

```powershell
npm run demo
```

Then open the presenter page, and press `Ctrl+C` in the demo terminal when done.

---

## Presenting

| Action | How |
|---|---|
| Next / previous slide | `→` `Space` / `←`, or the arrow buttons |
| Choose a deck | **Decks** in the app bar |
| Edit a preset’s questions | **Edit preset** next to the arrows, or **Presets** → **Edit** |
| Switch the running preset | **Presets** → click the preset |
| Ask a question | pick a type, write it, press **Ask students** |
| Stop answers | press **Stop answers** (red) |
| Discard the question | **Clear question** |
| Start the slide over | **reset** |
| Show the join code | the QR button, for the projector |
| Switch theme | the sun/moon button |

Students never see the counts — only their own answer — which keeps the signal
honest and avoids everyone piling on because "others did".

---

## Questions

A question is a **live moment**: compose it, press **Ask students**, and stop it
when you have what you need. Asking a new question clears the previous answers,
and changing the type warns you first only when answers would actually be lost.

| Type | Students see | You see |
|---|---|---|
| **Comprehension** | Understood / Not yet | Counts and a split bar |
| **Multiple choice** | One-of-N options | A bar per option |
| **Multiple answers** | Multi-select options | A bar per option; picks can outnumber students |
| **Number** | A numeric field | mean, median, low, high, and every value |
| **Free response** | A text box | The answers, listed |

Bars are scaled against the number of students who **answered**, not everyone
present — so a short bar means the room has not replied yet, not that everyone is
fine. The panel header says how many answered.

### Question presets

A deck can hold several **named presets**, each a set of questions for that
deck's slides. You edit them once, then a session runs the one you pick.

1. Open **Presets**, then **Edit** on a preset (or **+ New preset**).
2. Go to a slide, type its question and options. It **autosaves** — the card
   says "Saved".
3. Press **Finish editing** when you have covered the slides you want.

During class, **Edit preset** in the nav row edits the running preset, and
clicking a preset in **Presets** switches which one the session runs. Arriving on
a slide with a question **asks it automatically**; moving on **clears it** — the
question card and results empty out when the next slide has no question. Slides
with no question ask nothing. Use **Remove from this slide** to take a question
out of the preset.

Presets are named, so one deck can carry variants ("Week 1", "Week 2") or a
colleague's questions beside your own; names are unique inside a deck. They are
shared and saved in `decks/presets.json`, so with a GitHub token they survive a
restart along with uploaded decks. They hold questions, never answers, so a
preset never inherits another session's responses. Deleting a deck deletes its
presets.

---

## Hosting

**Render is a good fit** — it runs a normal Node process and supports
WebSockets on the free plan, which this app needs. (Avoid Vercel/Netlify: they
are serverless, and long-lived WebSocket connections are a poor fit.)

1. **Push to a private GitHub repo.**
   ```powershell
   git init
   git add .
   git commit -m "Lab Feedback Meter"
   git branch -M main
   git remote add origin https://github.com/<you>/lab-feedback-meter.git
   git push -u origin main
   ```
   Keep it **private**: uploaded decks are committed under `decks/` on purpose, because
   the deployed app has to serve it. Import your deck *before* pushing — the
   build installs production dependencies only, so the PDF importer is not
   available on the server.

2. **Create the service.** On [Render](https://render.com) → **New → Blueprint**
   → pick the repo. Render reads `render.yaml` and builds it. You get a URL like
   `https://lab-feedback-meter.onrender.com`.

3. **Get your key.** Render generates `PRESENTER_KEY` for you — copy it from the
   service's **Environment** tab. Your dashboard is then:
   ```
   https://<your-app>.onrender.com/present?key=<the-key>
   ```
   Bookmark that. Students just open `https://<your-app>.onrender.com/`.

The QR code and join URL come from the incoming request, so they point at the
public address automatically. A `Dockerfile` is included if you'd rather use
Fly, Railway, or a server of your own.

### Verify the deployment

```powershell
npm run verify -- https://<your-app>.onrender.com "your-key"
```

It checks the site is up, that the dashboard is genuinely locked (401 without the
key, 404 for the raw presenter file), that an unknown socket cannot claim to be
the presenter, and that your key works **the way a browser sends it**.

That last check matters more than it looks: a key containing `+` is decoded as a
*space* by most query parsers, so a raw key silently fails and you get a
misleading "key required" on your own dashboard. This app reads the key out of
the raw query string to avoid that, and the test suite covers a key containing
both `+` and `=`.

### Free plan caveats

- **It sleeps.** After ~15 minutes idle the service spins down and the first
  request takes 30–60s. Open your dashboard a few minutes before class.
- **While anyone has a page open, it stays awake.** Both pages send a heartbeat
  (students every 30s, the dashboard every 60s) and Render counts WebSocket
  messages as traffic — so a class in progress will not be interrupted. The only
  gap is *before* anyone connects, which the point above covers.
- **Live state doesn't survive a restart.** The free plan's disk is wiped, so a cold
  start means an empty session — fine if you start fresh each class.
- $7/month removes both.

### Making uploaded decks survive

Uploaded decks are committed to this repo, so they return with the next deploy.
That needs two things on Render:

1. **`GITHUB_TOKEN`** — a *fine-grained* token, scoped to **this repository only**,
   with **Contents: Read and write** and nothing else. Set it in the service's
   Environment tab; the blueprint already asks for it (`sync: false`).
2. **Auto-Deploy off** — already set in `render.yaml` (`autoDeploy: false`).
   Without it, every deck upload would push, rebuild and restart the app **and
   wipe the live session mid-class**. Deploy code changes with **Manual Deploy**
   in the Render dashboard instead.

With no token, uploads still work: they live on the server's disk and are lost
when it restarts. The Decks dialog tells you which mode you are in, and says so
if a commit fails.

> One shared presenter key means any TA can upload or delete decks, and every
> commit carries the token owner's name. Deletions are recoverable from git
> history.

---

## Who can see what

The student link is **public by design** — students have to be able to reach it.
Everything else is locked to your key.

| | Without the key | With `?key=` |
|---|---|---|
| Student page `/` | open | open |
| Session link `/s/CODE` | open — this *is* the student link | open |
| Slide images `/slides/<deck>/<file>` | only up to the current slide | any slide in the deck |
| Join QR page `/qr` | open (prints no URL) | open |
| Dashboard page `/present` | **401** | served |
| Session list `/api/sessions` | **401** | served |
| Session data `/api/state` | **401** | served |
| Question presets `/api/presets` | **401** | served |
| WebSocket — presenter role | **refused, socket closed** | full control |
| WebSocket — student role | open, for a real session | open |

The key is checked in **three** places, because the dashboard needs all three:
the page, the `/api/state` JSON, and the **WebSocket** itself. The presenter file
lives in `private/` rather than `public/`, so there is no direct URL that skips
the check, and the key is compared in constant time.

`npm run test:auth` proves every row of that table — including that a student
socket cannot promote itself into a presenter.

**What it does not protect:** anyone holding the student link can tap as an extra
"student". That's inherent to audience-response tools — the signal is only as
good as the room. Locking that down too would mean a per-session join code shown
only in the lab. Say the word if you want it.

> **Set a real key when hosting.** With `PRESENTER_KEY` unset, all of the above
> is disabled and the dashboard is wide open. Fine on localhost, not fine on the
> internet.

---

## Privacy design

- Students are identified only by a random token in their browser's
  `localStorage`. It is never linked to a name, account, or IP in the app.
- The presenter page receives how many students gave each answer, plus the text
  of free-response answers. Never which student gave which.
- Free-response text is anonymous by construction: there is no field that could
  carry an identity, even by accident.
- The student UI is dark and low-glare, and a selection is marked only by a thin
  edge and a slight tint — a glance at a neighbour's phone reveals little.
- Students see their own choice and nothing else: never others' answers, never
  the totals.
- On Render's free plan, live state lives in memory and is cleared on restart.
  Nothing is written to disk there.

---

## Things to know

- **A question is a live moment.** Answers belong to the question, not the slide.
  Asking a new one clears the previous answers, and there is no per-slide history.
- **"Present" counts idle phones.** Anyone seen in the last ~90 seconds counts as
  present, so a student who wandered off with the tab open inflates the
  denominator and makes the response rate look worse than it is. Read the
  header's "N of M answered" before drawing a conclusion from a low number.
- **Students cannot peek ahead.** Only the slides already shown are sent to them,
  and the slide images themselves refuse anything ahead of where the class has
  reached. The presenter is authenticated, so you may look ahead freely.
- **Keep the repo private.** Uploaded decks are committed under `decks/` so they
  survive a restart, which means your slides live in that repo.

---

## Layout

```
lab-feedback-meter/
├── server.js              Express + WebSocket server (all the logic)
├── public/                served to everyone
│   ├── index.html         student page (also served at /s/CODE)
│   ├── qr.html            full-screen join QR for a projector
│   └── style.css
├── private/               only reachable through key-checked routes
│   ├── sessions.html      session chooser
│   ├── present.html       one session's dashboard
│   └── present.css        dashboard styling (dark + light)
├── scripts/
│   └── import-slides.mjs  PDF → ./slides images
├── slides/                optional built-in deck — empty unless you import
├── decks/                 shared deck library + presets.json (committed for git persistence)
├── data/                  saved sessions (git-ignored)
├── test-e2e.mjs           counting behaviour            (npm test)
├── test-auth.mjs          who-can-access checks         (npm run test:auth)
├── test-upload.mjs        deck upload checks            (npm run test:upload)
├── verify-live.mjs        check a live deployment       (npm run verify)
├── render.yaml            Render blueprint
├── Dockerfile
└── .dockerignore
```

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `PRESENTER_KEY` | *(none)* | **Set this when hosting.** Locks the dashboard page, the state API and the presenter socket to `?key=…` |
| `PUBLIC_URL` | *(derived)* | Override the URL used in the QR code |
| `DATA_DIR` | `./data` | Where saved sessions live (keeps two instances separate) |
| `SLIDES_DIR` | `./slides` | Where the shared deck lives (point it at a disk if you add one) |
