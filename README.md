# Lab Feedback Meter

An anonymous, per-slide feedback meter for live labs and lectures.

Students open one URL on their phone and tap a single button when something
doesn't make sense. You see the percentage confused **on each slide** in real
time — and nothing that identifies who tapped.

- **Student side:** two choices — **Understood** or **Confused** — plus an optional
  anonymous note. Dark, low-glare UI so a phone screen doesn't stand out in a
  dim lab.
- **Presenter side:** live `% confused` per slide, a per-slide bar split into
  understood/confused, and the notes.
- Aggregates only. No names, ever.

---

## How it works

```
student phone ──tap──► server ──WebSocket──► presenter dashboard
                        │
                     one counter per slide
```

The app also presents your slides, so the "current slide" is a single source of
truth: when you advance, everyone's meter follows.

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

> The repo ships **three placeholder slides** ("Slide One/Two/Three") so you can
> try it immediately. Replace them with your real deck.

### 2. Run it

```powershell
npm start
```

- Presenter: <http://localhost:3000/present>
- Student: <http://localhost:3000/>

For a real class you need a **public URL** so phones can reach it — see
[Deploy](#deploy) below.

### 3. Rehearse (optional)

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
- **Sessions don't survive a restart.** The free plan's disk is wiped, so a cold
  start means an empty session — fine if you start fresh each class.
- $7/month removes both.

---

## Who can see what

The student link is **public by design** — students have to be able to reach it.
Everything else is locked to your key.

| | Without the key | With `?key=` |
|---|---|---|
| Student page `/` | open | open |
| Slide images `/slides/*` | open (students need them) | open |
| Dashboard page `/present` | **401** | served |
| Session data `/api/state` | **401** | served |
| WebSocket — presenter role | **refused, socket closed** | full control |
| WebSocket — student role | open | open |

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
│   ├── index.html         student page
│   └── style.css
├── private/
│   ├── present.html       dashboard — only via the key-checked route
│   └── present.css        dashboard styling (light theme)
├── scripts/
│   └── import-slides.mjs  PDF → ./slides images
├── slides/                your deck as images (001.png, 002.png, …)
├── data/                  saved session state (git-ignored)
├── test-e2e.mjs           counting behaviour            (npm test)
├── test-auth.mjs          who-can-access checks         (npm run test:auth)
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
| `DATA_DIR` | `./data` | Where the saved session lives (keeps two instances separate) |
