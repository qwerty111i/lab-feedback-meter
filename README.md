# CS 2200 Lab Feedback Meter

An anonymous, per-slide feedback meter for live labs and lectures.

Students open one URL on their phone and tap a single button when something
doesn't make sense. You see the percentage confused for the current slide in
real time — and nothing that identifies who tapped.

- **Student side:** two choices — **Understood** or **Confused** — plus an optional
  anonymous note. Dark, low-glare UI so a phone screen doesn't stand out in a
  dim lab.
- **Presenter side:** live `% confused` for the slide, and the notes students chose
  to write.
- **Sessions:** several TAs can each run their own session, with its own student
  link, QR code and responses. See [Sessions](#sessions).
- Aggregates only. No names, ever.

---

## How it works

```
student phone ──tap──► server ──WebSocket──► that session's dashboard
   /s/ABC123             │
                    one counter per slide,
                    kept per session
```

The app also presents your slides, so the "current slide" is a single source of
truth: when you advance, that session's meter follows.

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
- Each session keeps its **own** slide position, poll on/off, responses and notes.
- The **slide deck is shared** by every session. Uploading a new deck therefore
  resets *all* sessions, because the slide numbering just changed.
- Sessions nobody has touched for **7 days** are removed automatically. Deleting
  one from the chooser drops its responses immediately.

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
[Deploy](#deploy) below.

### 3. Create a session and load your deck

Open the dashboard (`/present`) and **create a session** — that is what gives you
a student link and QR code. Then click **Upload deck** in the app bar and pick
your PDF (from Google Slides: *File → Download → PDF Document*). The dashboard
reports progress, then how many slides it loaded.

> **Re-upload each class.** On a host with an ephemeral disk the uploaded deck is
> lost when the instance restarts, so the app falls back to whatever is committed
> in `./slides`. The dashboard says "No slides loaded" when that happens.

### 4. Rehearse (optional)

Simulate a class of 14 students, 5 of them confused, to check the dashboard:

```powershell
npm run demo
```

Then open the presenter page, and press `Ctrl+C` in the demo terminal when done.

---

## Presenting

The presenter page (`/present`) shows the current slide, the QR code, the live
percentage, a bar per slide, and any notes.

| Action | How |
|---|---|
| Next slide | `→`, `Space`, or **next** |
| Previous slide | `←` or **prev** |
| Jump to a slide | click its row, or a note's slide badge |
| Turn feedback off for a slide | click **feedback on** in the status bar |
| Start a fresh session | **reset** |

With feedback switched **off**, students see a plain *"Waiting for the next
slide"* holding screen instead of the two choices — for intro slides, admin, or
anything where "how was that slide?" makes no sense. Taps arriving from pages
still open in the background are ignored while it's off.

Students **never** see the counts — only their own choice — which keeps the
signal honest and avoids everyone piling on because "others did".

### What the numbers mean

- **`% confused`** = confused ÷ students *present*. That's the headline, and what
  the amber readout watches (it turns amber past ~30% with 3+ students).
- Each bar is split: **green = understood**, **amber = confused**, and the bar's
  full width is everyone *present*. So a short bar means most of the room simply
  hasn't answered — not that they're fine.
- **`responded`** counts everyone who tapped either button, which is how you
  tell a real signal apart from silence.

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
   Keep it **private**: `slides/` (your deck) is committed on purpose, because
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
| Slide images `/slides/*` | open (students need them) | open |
| Join QR page `/qr` | open (prints no URL) | open |
| Dashboard page `/present` | **401** | served |
| Session list `/api/sessions` | **401** | served |
| Session data `/api/state` | **401** | served |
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
- The presenter page only ever receives **counts per slide** and the text of
  notes students chose to write.
- Notes are anonymous by construction — there is no field that could carry an
  identity, even by accident.
- The student UI is dark and low-glare, and a selection is marked only by a thin
  edge and a slight tint — a glance at a neighbour's phone reveals little.
- Students see their own choice and nothing else: never others' answers, never
  the totals.
- On Render's free plan, live state lives in memory and is cleared on restart.
  Nothing is written to disk there.

---

## Things to know

- **Confusion is per slide.** If a student marks slide 4 and you advance, their
  choice clears for slide 5 — they'd tap again if they're still lost.
- **"Present" counts idle phones.** Anyone seen in the last ~90 seconds counts as
  present, so a student who wandered off with the tab open inflates the
  denominator and pushes the percentage *down*. If a slide reads suspiciously
  low, check `responded`: a big gap between present and responded usually means
  the room isn't answering, not that everyone's fine.
- **Herd effects are real.** One press can invite others. Hiding the aggregate
  from students helps, but a persistent ~30% on a slide is the signal to trust.
- **Slides are committed to the repo** so the deployed app can serve them —
  keep the repo private if your slides are course material.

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
