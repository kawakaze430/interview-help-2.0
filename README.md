<p align="center">
  <img src="src/app/icon.svg" alt="" width="80" height="80">
</p>

<h1 align="center">Interview Help 2.0</h1>

<p align="center">
  Your job search, on your own server: one profile, a tailored resume and cover letter for every job, and every application tracked from draft to offer.
</p>

<p align="center">
  <a href="https://github.com/kawakaze430/interview-help-2.0/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/kawakaze430/interview-help-2.0?label=release"></a>
  <a href="https://github.com/kawakaze430/interview-help-2.0/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/kawakaze430/interview-help-2.0/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-blue"></a>
  <img alt="Next.js 16" src="https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs">
  <img alt="PostgreSQL 18" src="https://img.shields.io/badge/PostgreSQL-18-4169E1?logo=postgresql&logoColor=white">
</p>

Interview Help 2.0 keeps your career history in one profile and turns it into a clean resume. For every job you apply to, it reads the posting, shows how you match, and drafts a tailored resume and cover letter that only use facts from your profile. You refine them in a chat, download them as PDFs and track each application from draft to offer.

It's for one person on a small server: one password, your data in your own PostgreSQL database (or a single SQLite file), and an AI model of your choice. That can be a local model through Ollama or LM Studio, so your profile and documents stay on your own hardware, or a hosted one (any OpenAI-compatible API, Anthropic or Mistral), which then receives what it writes from. [Privacy](PRIVACY.md) says what goes where.

**Get started:** [run it on your computer](#run-it-on-your-computer) in a few minutes, or [self-host it](#self-hosting) on a server.

The [desktop app source](desktop/) supports Windows and Linux. It can run the app locally or open your self-hosted instance. Check [Releases](https://github.com/kawakaze430/interview-help-2.0/releases) for installers when available.

## Demo

![Upstream demo: the dashboard, dragging a card on the board, a new application from a pasted posting, refining the tailored resume in the chat, the cover letter, and switching resume themes](.github/images/demo.gif)

<sub>Recorded in the upstream project with demo data (Jane Doe is made up) and a stand-in AI server that answers at once, played at 1.2× speed. With a real model, reading a posting and writing the documents takes from a few seconds to a few minutes.</sub>

## Features

- **Profile:** basics, skills and languages, experience and volunteering, projects, education, certifications, publications and references, in the order you choose, with a strength meter that counts only what a profile needs. Projects (side, open-source, course or thesis work) show what you can do where your job titles don't yet. Certifications keep who issued them, their dates, credential ID and a link to verify them. Publications are cited in your own style, with bold and italics, and go on resumes word for word. Start it from an existing resume (PDF, Word or Markdown) if you like.
- **Base resume:** twelve themes and a theme builder, previewed live and printed to PDF on the server. Duplicate themes, or share them as files.
- **Positions:** search postings near your city, or anywhere you choose, on every portal you switch on at once: JSearch (LinkedIn, Indeed and more), Adzuna, FreeHire (company career pages) and the Bundesagentur für Arbeit. Every posting lands once, even when several portals list it; save the good ones, dismiss the rest, score any of them against your profile, and start an application from a posting with one click. What you leave untouched moves to an Archive.
- **Startups:** startups that are hiring, from YC startups' job posts and Hacker News' monthly “Who is hiring?” thread, kept to the ones that hire where you live or remotely from your country and ranked against your profile, with the address each one publishes for applications. Interview Help 2.0 reads their sites politely and follows their robots.txt. Start an application to one with a click; you decide whom to write to.
- **Job agent (optional):** save up to three named searches and run the enabled ones once a day, in order. It skips what you've seen, scores the new postings against your profile and keeps the best on the Agent screen, with its reasons and the searches that found them. The searches share one schedule, score/draft limits and a budget of three first-page source requests per rolling 24 hours (failed attempts count; the whole batch waits until it fits). It can prepare tailored drafts too, which wait for your review. It never sends or applies.
- **New application:** paste a posting; Interview Help 2.0 pulls out the details and requirements, matches them against your profile, and writes a tailored resume and cover letter in the tone you pick.
- **Never invents experience:** drafts only use facts from your profile. What the posting asks for and your profile doesn't have is shown as a gap, not made up.
- **Refine:** ask for changes in a chat, edit or regenerate any part (every part of the cover letter too: sender, date, recipient, greeting and sign-off, written in the letter's language), undo AI changes or go back to any earlier version, keep private notes.
- **Send:** an email to go with each application, to whoever the posting says to send it to, ready to copy or open in your mail app, with the resume and cover letter PDFs to attach. Edit, rewrite or refine it like the documents.
- **MCP connector (optional):** use Interview Help 2.0 from Claude, on claude.ai, in the Desktop and mobile apps or in Claude's command-line app, on your own Claude plan, or from another MCP app such as n8n. Claude can search for jobs, score them against your profile, read your profile and applications, and save the resume and cover letter it writes as a Draft, checked like Interview Help 2.0's own. It never sends or deletes anything. Without an AI model of Interview Help 2.0's own, **Write it with Claude** hands a posting to a new Claude chat. Turn it on in Settings → MCP connector (see [Connecting Claude](https://github.com/kawakaze430/interview-help-2.0/wiki/Connecting-Claude)).
- **Gmail and Calendar (optional):** connect your Google account to send an application from your own address with its PDFs attached, see employers' replies next to each application, have the AI read what they ask and draft your answer from your profile, offer interview times you're free, and see your month and the week ahead on the dashboard, with interviews kept in step with Google Calendar both ways. Nothing is sent without your confirmation. Set it up by entering your Google OAuth client in Settings → Google, or with `DOSSIER_GOOGLE_CLIENT_ID` and `DOSSIER_GOOGLE_CLIENT_SECRET` (see [Connecting Gmail and Calendar](https://github.com/kawakaze430/interview-help-2.0/wiki/Connecting-Gmail-and-Calendar)).
- **Track:** a board and a table of every application, and a dashboard with your funnel (last 30 days, 90 days or all time), a week-by-week chart, what's worth a look next, upcoming interviews included, and a calendar.
- **Your data:** export and import everything as one file, nightly backups, and Delete everything.

## Screenshots

![The dashboard: your funnel, a week-by-week chart and what's worth a look next](.github/images/dashboard.png)

<table>
  <tr>
    <td width="50%"><img src=".github/images/application.png" alt="An application with its tailored resume and the chat that refines it"><br>An application: the tailored resume, and a chat to refine it</td>
    <td width="50%"><img src=".github/images/new-application.png" alt="A new application, showing how the profile matches the posting's requirements"><br>A new application: how you match the posting</td>
  </tr>
  <tr>
    <td><img src=".github/images/applications.png" alt="The applications board, with columns from draft to offer"><br>Every application on a board, from draft to offer</td>
    <td><img src=".github/images/find-jobs.png" alt="Find jobs: postings near the profile's city, with one open"><br>Find jobs and start an application from a posting</td>
  </tr>
  <tr>
    <td><img src=".github/images/resume.png" alt="The base resume next to its themes"><br>The base resume, with twelve themes and a theme builder</td>
    <td><img src=".github/images/profile.png" alt="The profile editor, with its sections and strength meter"><br>One profile that every resume and letter comes from</td>
  </tr>
  <tr>
    <td><img src=".github/images/inbox.png" alt="The inbox: employers' replies from Gmail, what each one asks, and mail to link to an application"><br>Replies from Gmail, read by the AI, with answers it drafts</td>
    <td><img src=".github/images/calendar.png" alt="The dashboard on a wide window, with the calendar beside the cards: the month, and the week ahead with an interview among the Google Calendar's events"><br>Your interviews and Google Calendar on the dashboard, kept in step</td>
  </tr>
</table>

<sub>The screenshots show the demo data: Jane Doe is made up.</sub>

## Run it on your computer

Clone the source and build the app locally. Docker Compose starts PostgreSQL 18
and the Next.js development server. For a production build use the separate
production configuration below.

```sh
git clone https://github.com/kawakaze430/interview-help-2.0.git
cd interview-help-2.0
cp .env.example .env
docker compose run --rm --no-deps app yarn hash-password
```

Set `DOSSIER_PASSWORD` in `.env` to the printed hash and set `DOSSIER_SECRET` to
the output of `openssl rand -base64 32`. Set `POSTGRES_PASSWORD` before using
the production configuration. The `DOSSIER_*` variable names are retained for
configuration compatibility.

```sh
docker compose up -d --build
```

Open [http://localhost:8080/login](http://localhost:8080/login).
Set `DOSSIER_PORT` to use another port. AI, Google, and job APIs are optional.
Use `docker compose -f compose.production.yml up -d --build` for the production
server with PostgreSQL, or `docker compose -f compose.sqlite.yml up -d --build`
for a single production container with persistent SQLite storage.

### Local SQLite development

Use Node 24 and the Yarn version pinned in `package.json`. Set the same
password hash and secret in `.env`. The SQLite database lives in the ignored
`data/` folder.

```sh
corepack enable
yarn install --frozen-lockfile
mkdir -p data
yarn generate
export DATABASE_URL="file:$PWD/data/interview-help.db"
export DOSSIER_DATA_DIR="$PWD/data"
yarn prisma migrate deploy
yarn prisma db seed
yarn dev --hostname 127.0.0.1 --port 8080
```

The [vendored portal catalog](vendor/MANIFEST.md) is available locally. Usage
telemetry and remote announcements require explicit endpoint configuration.
Daily release checks default to off and can be enabled under Settings → About.

## Self-hosting

Run `docker compose -f compose.production.yml up -d --build` with the
credentials described above. Put an HTTPS reverse proxy in front of the
loopback port and follow [SECURITY.md](SECURITY.md) for proxy setup.

## Documentation

- [Development setup and implementation notes](DEVELOPMENT.md)
- [Environment variables](.env.example)
- [Privacy policy](PRIVACY.md)
- [Vendored portal catalog](vendor/MANIFEST.md)

### Upgrading

Back up your data, pull the target revision, and rebuild using the same
Compose file and volumes. Review the [release notes](https://github.com/kawakaze430/interview-help-2.0/releases)
when updating to a tagged release.

## Community

Report bugs and discuss changes in [GitHub issues](https://github.com/kawakaze430/interview-help-2.0/issues).

## Known limitations

- **Desktop only:** made for a laptop or desktop browser, not for phones.
- **Single user:** one password and one profile; there are no accounts.
- **English interface:** the app itself is in English. Documents can be written in other languages; in the 21 built-in ones, their headings, dates and language levels are in that language too, and in one added with **Other language…** those stay in English.
- **One instance:** run a single copy of the app per database. The nightly backups, the AI job queue and the PDF browser live inside the app's process.

## Performance and sizing

Measured on 28 September 2026 with the production build in a container limited to 2 vCPUs and 1 GB:

- **PDFs:** the base resume renders in about 0.25 s, or 1 s when Chromium has to start first (it closes after five idle minutes). Two render at a time and the rest queue: six requested at once are done in 1.4 s. Interview Help 2.0 used at most about 520 MB, Chromium included, so give the container at least 768 MB.
- **Screens:** with ten times the demo data (90 applications), the dashboard and the applications list answer in 20–90 ms, and every query takes under a millisecond. With 900 applications they take up to about 0.2 s, mostly rendering; the tables are indexed for the queries they get.
- **Interactions** (changing a status, moving a card, switching tabs, opening an editor, typing, picking a theme) respond within 32 ms, and within about 100 ms on a CPU four times slower.

## Security

What protects your data, how to run Interview Help 2.0 safely and how to report a problem: see [SECURITY.md](SECURITY.md).

## Development

Working on Interview Help 2.0 itself: see [DEVELOPMENT.md](DEVELOPMENT.md).

## License

This standalone distribution derives from [Dossier by AienTech](https://github.com/AienTech/dossier), commit `42ebb3c0ecdf15e491966dd3445bf09ebde54842`.

Interview Help 2.0 is free software under the [GNU Affero General Public License v3.0](LICENSE). You may use, change and share it; if you run a changed version for others over a network, you must offer them its source code.
